import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { withFileLock } from 'copilot-extension-utils/files/lock';
import { readTextFile, updateTextFile } from 'copilot-extension-utils/files/atomic';
import { withWindowsFileGuard } from 'copilot-extension-utils/files/windows-guard';
import { fixture } from './helpers.mjs';

test('locks release on success and original operation failure', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'operation.lock');
  assert.equal(await withFileLock(path, () => 42), 42);
  const failure = new Error('operation failed');
  await assert.rejects(withFileLock(path, () => { throw failure; }), error => error === failure);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('foreign locks are never reclaimed, including empty or malformed locks', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'operation.lock');
  for (const content of ['', 'not a lock receipt']) {
    await writeFile(path, content);
    await assert.rejects(withFileLock(path, () => assert.fail(), { timeoutMs: 0 }), { code: 'ERR_LOCK_TIMEOUT' });
    assert.equal(await readFile(path, 'utf8'), content);
  }
});

test('aborted acquisition leaves foreign ownership intact', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'operation.lock');
  await writeFile(path, 'foreign');
  const controller = new AbortController();
  const pending = withFileLock(path, () => assert.fail(), { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await readFile(path, 'utf8'), 'foreign');
});

test('Windows transient access denial is retried while permanent denial retains its cause', {
  skip: process.platform !== 'win32',
}, async t => {
  const directory = await fixture(t);
  const path = join(directory, 'operation.lock');
  const original = fs.open;
  const denial = Object.assign(new Error('access denied'), { code: 'EPERM' });
  let attempts = 0;
  const mocked = t.mock.method(fs, 'open', async (...args) => {
    if (++attempts === 1) throw denial;
    return original(...args);
  });
  assert.equal(await withFileLock(path, () => 42, { retryMs: 1 }), 42);
  assert.equal(attempts, 2);
  mocked.mock.mockImplementation(async () => { throw denial; });
  await assert.rejects(withFileLock(path, () => assert.fail(), { timeoutMs: 0 }), error =>
    error.code === 'ERR_LOCK_TIMEOUT' && error.cause === denial);
});

test('ownership changes are explicit and a release failure does not hide an operation failure', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'operation.lock');
  const failure = new Error('operation failed');
  await assert.rejects(withFileLock(path, async () => {
    await writeFile(path, 'foreign');
    throw failure;
  }), error => error instanceof AggregateError && error.errors[0] === failure
    && error.errors[1].code === 'ERR_LOCK_OWNERSHIP');
  assert.equal(await readFile(path, 'utf8'), 'foreign');
});

test('atomic updates initialize missing files and leave identical text untouched', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  const first = await updateTextFile(path, current => {
    assert.equal(current, null);
    return '\ufeffhello\r\n';
  }, { expectedText: null });
  assert.equal(first.changed, true);
  const before = await stat(path);
  const second = await updateTextFile(path, text => text);
  assert.equal(second.changed, false);
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(path, 'utf8'), '\ufeffhello\r\n');
  assert.deepEqual(await readdir(directory), ['state.txt']);
});

test('stale expectations reject before calling the updater', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, 'current');
  await assert.rejects(updateTextFile(path, () => assert.fail(), { expectedText: 'old' }), { code: 'ERR_FILE_CONFLICT' });
  assert.equal(await readFile(path, 'utf8'), 'current');
});

test('atomic updates return the update result after a custom lock releases', async t => {
  const path = join(await fixture(t), 'state.txt');
  const options = { async guard(_, write) { await write(); } };
  assert.deepEqual(await updateTextFile(path, () => 'committed', options), { changed: true, text: 'committed' });
  assert.equal(await readFile(path, 'utf8'), 'committed');
  assert.equal(await updateTextFile(path, () => assert.fail(), { guard: () => 'skipped' }), 'skipped');
  assert.equal(await readFile(path, 'utf8'), 'committed');
});

test('readTextFile stays unguarded by default and coordinates through an opt-in guard when provided', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  // Unguarded read still succeeds even when a foreign lock file exists.
  await writeFile(`${path}.lock`, 'foreign');
  assert.equal(await readTextFile(path), null);
  await writeFile(path, 'hello');
  assert.equal(await readTextFile(path), 'hello');
  await assert.rejects(readTextFile(path, { guard: withFileLock, timeoutMs: 0 }), { code: 'ERR_LOCK_TIMEOUT' });

  const missing = join(directory, 'missing.txt');
  const customLock = join(directory, 'shared.lock');
  const observed = [];
  const customGuard = async (lockPath, read, options) => {
    observed.push({ lockPath, timeoutMs: options.timeoutMs });
    await read();
  };
  assert.equal(await readTextFile(missing, { guard: customGuard, lockPath: customLock, timeoutMs: 123 }), null);
  assert.equal(await readTextFile(path, { guard: customGuard, lockPath: customLock, timeoutMs: 456 }), 'hello');
  assert.deepEqual(observed, [
    { lockPath: customLock, timeoutMs: 123 },
    { lockPath: customLock, timeoutMs: 456 },
  ]);
  assert.equal(await readTextFile(path, { guard: () => 'skipped' }), 'skipped');
  await assert.rejects(readTextFile(path, { guard: 'not-a-function' }), TypeError);
  await assert.rejects(readTextFile(path, { guard: customGuard, lockPath: path }), TypeError);
});

test('guarded Windows reads and atomic writes coordinate concurrently without EPERM or leftover temps', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.json');
  const options = { guard: withWindowsFileGuard, timeoutMs: 15_000 };
  await updateTextFile(path, () => JSON.stringify({ count: 0 }), options);

  const operations = [];
  for (let index = 0; index < 80; index++) {
    operations.push(updateTextFile(path, text => {
      const parsed = JSON.parse(text);
      return JSON.stringify({ count: parsed.count + 1 });
    }, options));
    operations.push(readTextFile(path, options).then(text => {
      assert.equal(typeof JSON.parse(text).count, 'number');
    }));
  }
  await Promise.all(operations);
  assert.deepEqual(JSON.parse(await readTextFile(path, options)), { count: 80 });
  assert.deepEqual(await readdir(directory), ['state.json']);
});

test('Windows atomic updates retry transient EPERM and EBUSY rename errors up to three times', {
  skip: process.platform !== 'win32', timeout: 10_000,
}, async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, 'v1');
  const realRename = fs.rename;
  const transient = ['EPERM', 'EBUSY', 'EPERM'];
  let attempts = 0;
  const mocked = t.mock.method(fs, 'rename', async (...args) => {
    attempts++;
    const code = transient.shift();
    if (code) throw Object.assign(new Error(`transient ${code}`), { code });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const records = [];
  const result = await updateTextFile(path, () => 'v2', {
    guard: withWindowsFileGuard,
    diagnostics: { debug: true, write: record => records.push(record) },
  });
  assert.deepEqual(result, { changed: true, text: 'v2' });
  assert.equal(attempts, 4);
  assert.equal(await readFile(path, 'utf8'), 'v2');
  assert.deepEqual(await readdir(directory), ['state.txt']);
  assert.deepEqual(
    records.filter(record => record.event === 'file.update.rename_retried').map(record => record.fields.attempts),
    [1, 2, 3],
  );
});

test('Windows rename retries preserve error, destination and temp evidence when exhausted, conflicted or aborted', {
  skip: process.platform !== 'win32', timeout: 10_000,
}, async t => {
  const directory = await fixture(t);
  const busyPath = join(directory, 'busy.txt');
  await writeFile(busyPath, 'original');
  const busyError = Object.assign(new Error('still busy'), { code: 'EBUSY' });
  let busyAttempts = 0;
  const mocked = t.mock.method(fs, 'rename', async () => {
    busyAttempts++;
    throw busyError;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });

  let busyTemp;
  await assert.rejects(updateTextFile(busyPath, () => 'next', { guard: withWindowsFileGuard }), error => {
    busyTemp = error.temporaryPath;
    return error.code === 'EBUSY' && error.cause === busyError;
  });
  assert.equal(busyAttempts, 4);
  assert.equal(await readFile(busyPath, 'utf8'), 'original');
  assert.ok((await stat(busyTemp)).isFile());

  // If the target changes before a retry, abort with ERR_FILE_CONFLICT instead of overwriting it.
  const conflictPath = join(directory, 'conflict.txt');
  await writeFile(conflictPath, 'before');
  let conflictAttempts = 0;
  mocked.mock.mockImplementation(async () => {
    conflictAttempts++;
    await writeFile(conflictPath, 'competing');
    throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
  });
  let conflictTemp;
  await assert.rejects(updateTextFile(conflictPath, () => 'mine', { guard: withWindowsFileGuard }), error => {
    conflictTemp = error.temporaryPath;
    return error.code === 'ERR_FILE_CONFLICT';
  });
  assert.equal(conflictAttempts, 1);
  assert.equal(await readFile(conflictPath, 'utf8'), 'competing');
  assert.ok((await stat(conflictTemp)).isFile());

  // Aborting signal cancels the retry delay promptly without another rename attempt.
  const abortPath = join(directory, 'abort.txt');
  await writeFile(abortPath, 'steady');
  const controller = new AbortController();
  let abortAttempts = 0;
  mocked.mock.mockImplementation(async () => {
    abortAttempts++;
    setTimeout(() => controller.abort(), 10);
    throw Object.assign(new Error('transient lock'), { code: 'EPERM' });
  });
  let abortTemp;
  await assert.rejects(updateTextFile(abortPath, () => 'cancelled', {
    guard: withWindowsFileGuard, signal: controller.signal,
  }), error => {
    abortTemp = error.temporaryPath;
    return error.code === 'ABORT_ERR' && error.cause?.name === 'AbortError';
  });
  assert.equal(abortAttempts, 1);
  assert.equal(await readFile(abortPath, 'utf8'), 'steady');
  assert.ok((await stat(abortTemp)).isFile());
});

test('Windows guard excludes a live writer and releases an interrupted atomic update on process exit', {
  skip: process.platform !== 'win32', timeout: 20_000,
}, async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, 'checkpoint');
  const worker = fileURLToPath(new URL('./fixtures/update-worker.mjs', import.meta.url));
  const child = fork(worker, [path, 'interrupt-before-replace'], { windowsHide: true });
  const exited = once(child, 'exit');
  try {
    const ready = once(child, 'message').then(([message]) => message);
    assert.equal(await Promise.race([ready, exited]), 'before-replace');
    await assert.rejects(withWindowsFileGuard(`${path}.lock`, () => assert.fail(), { timeoutMs: 0 }), {
      code: 'ERR_LOCK_TIMEOUT',
    });
    assert.equal(await readFile(path, 'utf8'), 'checkpoint');
    assert.ok((await readdir(directory)).some(name => name.endsWith('.tmp')));
    assert.ok(!(await readdir(directory)).includes('state.txt.lock'));
  } finally {
    if (child.connected) child.send('interrupt');
    assert.deepEqual(await exited, [23, null]);
  }
  const restored = await updateTextFile(path, previous => `${previous} restored`, { guard: withWindowsFileGuard });
  assert.deepEqual(restored, { changed: true, text: 'checkpoint restored' });
  assert.equal(await readFile(path, 'utf8'), 'checkpoint restored');
});

test('a temporary close failure cannot hide the write failure or replace existing data', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, 'original');
  const writeFailure = new Error('write failed');
  const closeFailure = new Error('close failed');
  const originalOpen = fs.open;
  const mocked = t.mock.method(fs, 'open', async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0].endsWith('.tmp')) {
      t.mock.method(handle, 'writeFile', async () => { throw writeFailure; });
      const close = handle.close.bind(handle);
      t.mock.method(handle, 'close', async () => {
        await close();
        throw closeFailure;
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  let temporaryPath;
  await assert.rejects(updateTextFile(path, () => 'replacement'), error => {
    temporaryPath = error.temporaryPath;
    return error.cause instanceof AggregateError
      && error.cause.errors[0] === writeFailure && error.cause.errors[1] === closeFailure;
  });
  assert.equal(await readFile(path, 'utf8'), 'original');
  assert.ok((await stat(temporaryPath)).isFile());
  await assert.rejects(stat(`${path}.lock`), { code: 'ENOENT' });
});

test('non-cooperating edits detected during an update are preserved', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, 'original');
  await assert.rejects(updateTextFile(path, async () => {
    await writeFile(path, 'external edit');
    return 'replacement';
  }), { code: 'ERR_FILE_CONFLICT' });
  assert.equal(await readFile(path, 'utf8'), 'external edit');
  assert.deepEqual(await readdir(directory), ['state.txt']);
});

test('concurrent processes share the lock rather than overwriting increments', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'counter.txt');
  const worker = fileURLToPath(new URL('./fixtures/update-worker.mjs', import.meta.url));
  const outcomes = await Promise.allSettled(Array.from({ length: 3 }, () =>
    promisify(execFile)(process.execPath, [worker, path], { windowsHide: true, timeout: 60_000 })));
  const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
  if (failures.length) throw new AggregateError(failures, 'Contending worker processes failed.');
  assert.equal(await readFile(path, 'utf8'), '24');
  assert.deepEqual(await readdir(directory), ['counter.txt']);
});

test('invalid UTF-8, directories and updater failures cannot replace user data', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await writeFile(path, Buffer.from([255]));
  await assert.rejects(updateTextFile(path, () => 'replacement'), TypeError);
  assert.deepEqual(await readFile(path), Buffer.from([255]));
  const child = join(directory, 'child');
  await mkdir(child);
  await assert.rejects(updateTextFile(child, () => 'replacement'), /regular/);
  await writeFile(path, 'original');
  await assert.rejects(updateTextFile(path, () => null), TypeError);
  const failure = new Error('updater failed');
  await assert.rejects(updateTextFile(path, () => { throw failure; }), error => error === failure);
  assert.equal(await readFile(path, 'utf8'), 'original');
});

test('a lock path alias cannot replace the target with a lock receipt', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'state.txt');
  await assert.rejects(updateTextFile(path, () => 'replacement', { lockPath: path }), TypeError);
  assert.deepEqual(await readdir(directory), []);
});

test('a symlink target is refused rather than replaced or followed', async t => {
  const directory = await fixture(t);
  const target = join(directory, 'target.txt');
  const path = join(directory, 'link.txt');
  await writeFile(target, 'original');
  try {
    await symlink(target, path);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.skip('Creating symbolic links is not permitted on this host.');
    return;
  }
  await assert.rejects(updateTextFile(path, () => 'replacement'), /non-symlink/);
  assert.equal(await readFile(target, 'utf8'), 'original');
});
