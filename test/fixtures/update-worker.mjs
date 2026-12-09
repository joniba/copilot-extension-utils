import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { updateTextFile } from 'copilot-extension-utils/files/atomic';
import { withWindowsFileGuard } from 'copilot-extension-utils/files/windows-guard';

const [, , path, mode] = process.argv;
if (mode === 'interrupt-before-replace') {
  process.on('message', command => { if (command === 'interrupt') process.exit(23); });
  fs.rename = async () => {
    process.send('before-replace');
    await new Promise(() => {});
  };
  syncBuiltinESMExports();
  await updateTextFile(path, () => 'interrupted', { guard: withWindowsFileGuard });
} else {
  for (let index = 0; index < 8; index++) {
    // Exercise serialization without imposing the production deadline on a loaded runner.
    await updateTextFile(path, current => String(Number(current ?? 0) + 1), { timeoutMs: 30_000 });
  }
}
