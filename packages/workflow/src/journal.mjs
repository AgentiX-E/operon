// Append-only, digest-chained authority journal.
//
// Every record carries the digest of the previous record, so tampering or a
// missing entry breaks the chain at a named lsn. When a file is supplied the
// whole log is replaced through temp + fsync + rename; a crash leaves either
// the previous complete log or the new complete log.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hash } from './hash.mjs';
import { WorkflowError, WORKFLOW_ERRORS } from './errors.mjs';

const GENESIS = 'GENESIS';

// A stored log is authority input, not trusted memory: parse and shape-check it
// before exposing a journal. Digest and linkage mismatches are left to verify()
// so a tampered entry is reported by its lsn and reason rather than crashing.
function loadEntries(file) {
  if (file === null || !existsSync(file)) return [];
  const corrupt = (message, details = {}) => new WorkflowError(
    WORKFLOW_ERRORS.JOURNAL_CORRUPT, message, { file, ...details },
  );
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw corrupt(`journal ${file} cannot be read: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw corrupt(`journal ${file} must hold an array of entries`);
  parsed.forEach((entry, index) => {
    const shaped = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    if (!shaped || !Number.isInteger(entry.lsn) || typeof entry.prev !== 'string' || typeof entry.digest !== 'string') {
      throw corrupt(`journal ${file} entry ${index + 1} is malformed`, { lsn: index + 1 });
    }
  });
  return parsed;
}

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
  const entries = loadEntries(file);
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
