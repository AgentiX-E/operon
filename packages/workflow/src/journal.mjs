// Append-only, digest-chained authority journal.
//
// Every record carries the digest of the previous record, so tampering or a
// missing entry breaks the chain at a named lsn. When a file is supplied the
// whole log is replaced through temp + fsync + rename; a crash leaves either
// the previous complete log or the new complete log.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hash } from './hash.mjs';

const GENESIS = 'GENESIS';

function persist(file, entries) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, JSON.stringify(entries));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

export function createJournal({ file = null } = {}) {
  const entries = file !== null && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const lastDigest = () => (entries.length > 0 ? entries[entries.length - 1].digest : GENESIS);

  return {
    append(partial) {
      const base = { lsn: entries.length + 1, prev: lastDigest(), ...partial };
      const entry = Object.freeze({ ...base, digest: hash(base) });
      entries.push(entry);
      if (file !== null) persist(file, entries);
      return entry;
    },
    readAfter(lsn = 0, limit = Infinity) {
      return entries.filter((entry) => entry.lsn > lsn).slice(0, limit);
    },
    head() {
      return { lsn: entries.length, digest: lastDigest() };
    },
    all() {
      return [...entries];
    },
    verify() {
      let prev = GENESIS;
      for (const [i, entry] of entries.entries()) {
        if (entry.lsn !== i + 1) return { ok: false, lsn: entry.lsn, reason: 'lsn' };
        if (entry.prev !== prev) return { ok: false, lsn: entry.lsn, reason: 'prev' };
        const { digest, ...base } = entry;
        if (hash(base) !== digest) return { ok: false, lsn: entry.lsn, reason: 'digest' };
        prev = digest;
      }
      return { ok: true, lsn: entries.length };
    },
  };
}
