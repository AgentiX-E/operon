// Atomic JSON persistence for the host stores: tmp + fsync + rename.
//
// A reader never sees a half-written file: the new content is written to a
// sibling temporary file, flushed, and only then renamed over the target.

import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export function writeAtomicJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'w', 0o600);
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* descriptor already closed */ }
    }
    try { rmSync(tmp, { force: true }); } catch { /* temporary file already gone */ }
    throw error;
  }
}
