import { withFileLock } from '../files/lock.mjs';
import { withWindowsFileGuard } from '../files/windows-guard.mjs';

export function withStatusLock(path, action, options) {
  return process.platform === 'win32' ? withWindowsFileGuard(path, action, options) : withFileLock(path, action, options);
}
