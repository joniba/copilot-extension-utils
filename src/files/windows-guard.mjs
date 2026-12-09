import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function withWindowsFileGuard(path, action, {
  timeoutMs = 5000, retryMs = 25, signal, retryRef = true,
} = {}) {
  if (process.platform !== 'win32') {
    throw Object.assign(new Error('The Windows file guard requires Windows.'), { code: 'ERR_GUARD_PLATFORM' });
  }
  if (typeof path !== 'string' || !isAbsolute(path) || typeof action !== 'function') {
    throw new TypeError('Provide an absolute Windows file guard path and action.');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(retryMs) || retryMs <= 0) {
    throw new RangeError('Invalid file guard timing.');
  }
  const key = join(await realpath(dirname(path)), basename(path)).toLowerCase();
  // Keep the original namespace so already installed status writers still coordinate.
  const address = `\\\\.\\pipe\\extension-utils-status-${createHash('sha256').update(key).digest('hex')}`;
  const deadline = performance.now() + timeoutMs;
  let server;
  for (;;) {
    signal?.throwIfAborted();
    server = createServer(socket => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(address, resolve);
      });
      break;
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw Object.assign(new Error('Windows file guard acquisition timed out.', { cause: error }), { code: 'ERR_LOCK_TIMEOUT' });
      }
      await delay(Math.min(remaining, retryMs), undefined, { signal, ref: retryRef !== false });
    }
  }
  const outcome = await Promise.resolve().then(() => {
    signal?.throwIfAborted();
    return action();
  }).then(value => ({ value }), error => ({ failed: true, error }));
  try {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } catch (error) {
    if (outcome.failed) throw new AggregateError([outcome.error, error], 'Guarded action and release both failed.');
    throw error;
  }
  if (outcome.failed) throw outcome.error;
  return outcome.value;
}
