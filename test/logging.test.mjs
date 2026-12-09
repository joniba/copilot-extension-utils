import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { withWindowsFileGuard } from 'copilot-extension-utils/files/windows-guard';
import { redact } from 'copilot-extension-utils/logging/redaction';
import { createLogger } from 'copilot-extension-utils/logging/logger';
import { createRotatingFileSink } from 'copilot-extension-utils/logging/rotating-file';
import { fixture } from './helpers.mjs';

test('redaction handles credentials, nested errors and cycles without changing inputs', () => {
  const token = ['ghp', 'syntheticvalue'].join('_');
  const input = {
    accessToken: 'private value',
    nested: [{ 'API-KEY': 'private value', text: `Bearer synthetic ${token}` }],
    error: new Error('password=synthetic', { cause: new Error('https://user:pass@example.invalid') }),
    aggregate: new AggregateError([new Error('{"client_secret": "synthetic with spaces"}')], 'failure'),
  };
  input.self = input;
  const output = redact(input);
  const encoded = JSON.stringify(output);
  for (const secret of ['private value', 'synthetic', token, 'user:pass']) assert.ok(!encoded.includes(secret));
  assert.equal(output.self, '[circular]');
  assert.equal(input.accessToken, 'private value');
  assert.equal(output.error.name, 'Error');
  assert.equal(output.aggregate.errors.length, 1);
});

test('redaction bounds strings and collection depth but permits repeated non-circular objects', () => {
  const shared = { elapsedMs: 2 };
  const output = redact({ long: 'x'.repeat(9000), values: [shared, shared], many: Array(101).fill(1) });
  assert.ok(output.long.endsWith('[truncated]'));
  assert.deepEqual(output.values[0], output.values[1]);
  assert.equal(output.many.at(-1), '[truncated]');
  let deep = {};
  for (let index = 0; index < 12; index++) deep = { child: deep };
  assert.ok(JSON.stringify(redact(deep)).includes('[depth limit]'));
});

test('logger allowlists metadata and redacts before every destination', async () => {
  const received = [];
  const logger = createLogger({
    fields: ['elapsedMs', 'error'],
    sinks: [record => received.push(record)],
    now: () => new Date('2026-01-01T00:00:00Z'),
  });
  const record = await logger.record('warn', 'worker.failed', {
    elapsedMs: 40, body: 'private content', error: new Error('token=private'),
    timestamp: 'forged', level: 'forged',
  });
  assert.equal(received[0], record);
  assert.equal(record.timestamp, '2026-01-01T00:00:00.000Z');
  assert.equal(record.level, 'warn');
  assert.equal(record.fields.elapsedMs, 40);
  assert.equal(record.fields.error.message, 'token=[redacted]');
  assert.ok(!JSON.stringify(record).includes('private'));
  assert.equal(record.fields.body, undefined);
});

test('a failed log sink cannot prevent another sink and failures remain explicit', async () => {
  const failure = new Error('sink unavailable');
  const received = [];
  const logger = createLogger({
    fields: [], sinks: [() => { throw failure; }, async record => received.push(record)],
  });
  await assert.rejects(logger.record('error', 'worker.failed'), error =>
    error instanceof AggregateError && error.errors[0] === failure);
  assert.equal(received.length, 1);
});

test('logger rejects dynamic event messages and invalid configuration before delivery', async () => {
  assert.throws(() => createLogger({ sinks: [], fields: [] }));
  assert.throws(() => createLogger({ sinks: [() => {}] }));
  const logger = createLogger({ sinks: [() => assert.fail('must not send')], fields: [] });
  await assert.rejects(logger.record('info', 'a message with content'), TypeError);
  await assert.rejects(logger.record('unsupported', 'event'), TypeError);
});

test('rotation stays byte-bounded, retains the newest records and resumes indefinitely', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'debug.jsonl');
  const sink = createRotatingFileSink({ path, maxBytes: 100, backups: 2 });
  for (let index = 0; index < 30; index++) await sink({ index, text: 'unicode: \u00e9' });
  const files = await readdir(directory);
  assert.deepEqual(files.sort(), ['debug.jsonl', 'debug.jsonl.1', 'debug.jsonl.2']);
  const records = [];
  for (const name of files) {
    const file = join(directory, name);
    assert.ok((await stat(file)).size <= 100);
    records.push(...(await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)));
  }
  assert.ok(records.some(record => record.index === 29));
  assert.ok(!records.some(record => record.index === 0));
});

test('separate file sinks coordinate writes without lost or broken records', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'debug.jsonl');
  const left = createRotatingFileSink({ path });
  const right = createRotatingFileSink({ path });
  const outcomes = await Promise.allSettled(Array.from({ length: 20 }, (_, index) =>
    (index % 2 ? left : right)({ index })));
  const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
  if (failures.length) throw new AggregateError(failures, 'Contending file sinks failed.');
  const records = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.index).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
  for (const parity of [0, 1]) {
    assert.deepEqual(records.filter(record => record.index % 2 === parity).map(record => record.index),
      Array.from({ length: 10 }, (_, index) => index * 2 + parity));
  }
  await assert.rejects(stat(`${path}.lock`), { code: 'ENOENT' });
});

test('a failed append remains observable without poisoning later queued writes', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'debug.jsonl');
  const failure = new Error('append failed');
  const append = fs.appendFile;
  let attempts = 0;
  const mocked = t.mock.method(fs, 'appendFile', async (...args) => {
    if (++attempts === 1) throw failure;
    return append(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  const sink = createRotatingFileSink({ path });
  const outcomes = await Promise.allSettled([sink({ index: 1 }), sink({ index: 2 })]);
  assert.equal(outcomes[0].status, 'rejected');
  assert.equal(outcomes[0].reason, failure);
  assert.equal(outcomes[1].status, 'fulfilled');
  assert.equal(JSON.parse((await readFile(path, 'utf8')).trim()).index, 2);
  await assert.rejects(stat(`${path}.lock`), { code: 'ENOENT' });
});

test('oversized or unserializable records fail without changing existing logs', async t => {
  const directory = await fixture(t);
  const path = join(directory, 'debug.jsonl');
  await writeFile(path, 'original\n');
  const sink = createRotatingFileSink({ path, maxBytes: 20 });
  await assert.rejects(sink({ text: 'x'.repeat(100) }), RangeError);
  await assert.rejects(sink(undefined), TypeError);
  assert.equal(await readFile(path, 'utf8'), 'original\n');
  assert.deepEqual(await readdir(directory), ['debug.jsonl']);
});

test('partial appends retain their bytes and later records remain independently readable', async t => {
  const path = join(await fixture(t), 'debug.jsonl');
  const open = fs.open;
  const fail = new Error('append interrupted');
  const fragment = '{"partial"';
  let failed = false;
  const shim = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === path && args[1] === 'a') {
      const append = handle.appendFile.bind(handle);
      t.mock.method(handle, 'appendFile', async (content, options) => {
        if (!failed && content.includes('"partial"')) {
          failed = true;
          await append(fragment, options);
          throw fail;
        }
        return append(content, options);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    shim.mock.restore();
    syncBuiltinESMExports();
  });
  const sink = createRotatingFileSink({ path, maxBytes: 100, separatePartialLine: true });
  const successor = createRotatingFileSink({ path, maxBytes: 100, separatePartialLine: true });
  await sink({ first: 1 });
  await assert.rejects(sink({ partial: 2 }), error => error.deliveryOutcome === 'uncertain' && error.cause === fail);
  await successor({ next: 3 });
  const [first, broken, next] = (await readFile(path, 'utf8')).trimEnd().split('\n');
  assert.deepEqual(JSON.parse(first), { first: 1 });
  assert.equal(broken, fragment);
  assert.deepEqual(JSON.parse(next), { next: 3 });
});

test('a Windows log guard releases when a writer exits during an append', {
  skip: process.platform !== 'win32', timeout: 12_000,
}, async t => {
  const path = join(await fixture(t), 'debug.jsonl');
  const fragment = '{"partial"';
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { withWindowsFileGuard } from 'copilot-extension-utils/files/windows-guard';
    import { createRotatingFileSink } from 'copilot-extension-utils/logging/rotating-file';
    const path = ${JSON.stringify(path)};
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (args[0] === path && args[1] === 'a') {
        const append = handle.appendFile.bind(handle);
        handle.appendFile = async () => {
          await append(${JSON.stringify(fragment)}, 'utf8');
          process.exit(23);
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    await createRotatingFileSink({ path, separatePartialLine: true, guard: withWindowsFileGuard })({ partial: true });
  `], { cwd: new URL('../', import.meta.url), windowsHide: true, timeout: 8000 }), { code: 23 });
  assert.equal(await readFile(path, 'utf8'), fragment);
  await assert.rejects(stat(`${path}.lock`), { code: 'ENOENT' });
  const sink = createRotatingFileSink({ path, separatePartialLine: true, guard: withWindowsFileGuard });
  await sink({ next: 1 });
  assert.equal(await readFile(path, 'utf8'), `${fragment}\n{"next":1}\n`);
});

test('a file-open failure is known not to have written any log bytes', async t => {
  const path = join(await fixture(t), 'debug.jsonl');
  const open = fs.open;
  const failure = Object.assign(new Error('file could not open'), { code: 'EMFILE' });
  const shim = t.mock.method(fs, 'open', (...args) => {
    if (args[0] === path && args[1] === 'a') throw failure;
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    shim.mock.restore();
    syncBuiltinESMExports();
  });
  const sink = createRotatingFileSink({ path, separatePartialLine: true });
  await assert.rejects(sink({ seq: 1 }), error =>
    error.deliveryOutcome === 'not-written' && error.cause === failure);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('a separator that would exceed the cap rotates without rewriting the uncertain tail', async t => {
  const path = join(await fixture(t), 'debug.jsonl');
  const fragment = '{"partial"';
  const next = { next: 1 };
  const maxBytes = Buffer.byteLength(`${fragment}${JSON.stringify(next)}\n`);
  await writeFile(path, fragment);
  await createRotatingFileSink({ path, maxBytes, separatePartialLine: true })(next);
  assert.equal(await readFile(`${path}.1`, 'utf8'), fragment);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), next);
});

test('append completion is distinguishable from a subsequent lock release failure', async t => {
  const path = join(await fixture(t), 'debug.jsonl');
  const failure = new Error('lock release failed');
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', async target => {
    if (target === `${path}.lock`) throw failure;
    return unlink(target);
  });
  const expected = { event: 'write.completed' };
  const sink = createRotatingFileSink({ path, separatePartialLine: true });
  await assert.rejects(sink(expected), error => error.deliveryOutcome === 'written' && error.cause === failure);
  assert.equal(await readFile(path, 'utf8'), `${JSON.stringify(expected)}\n`);
});
