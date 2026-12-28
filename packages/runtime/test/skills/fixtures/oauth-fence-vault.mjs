// File-backed compare-and-set OAuth2 refresh vault used by the multi-process
// fence E2E test. A lock file serializes read-modify-write transitions across
// independent OS processes and the state file is replaced atomically by rename.
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOCK_STALE_MS = 2000;
let nonce = 0;

async function acquireLock(lockPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close();
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
        throw statError;
      }
      if (attempt > 20_000) throw new Error('oauth fence vault lock timed out');
      await new Promise((resolve) => { setTimeout(resolve, 1 + (attempt % 5)); });
    }
  }
}

export function createFileVault(dir) {
  const statePath = join(dir, 'vault-state.json');
  const lockPath = join(dir, 'vault-state.lock');

  const readState = async () => {
    try {
      const text = await readFile(statePath, 'utf8');
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  };

  const writeState = async (state) => {
    nonce += 1;
    const tmpPath = `${statePath}.${process.pid}.${nonce}.tmp`;
    await writeFile(tmpPath, JSON.stringify(state));
    await rename(tmpPath, statePath);
  };

  return {
    async read(credentialId) {
      const state = await readState();
      const record = state[credentialId];
      return record === undefined ? undefined : structuredClone(record);
    },
    async compareAndSet(credentialId, expectedEpoch, next) {
      if (next === null || typeof next !== 'object' || !Number.isSafeInteger(next.epoch)) return false;
      await acquireLock(lockPath);
      try {
        const state = await readState();
        const current = state[credentialId];
        const currentEpoch = current === undefined ? null : current.epoch;
        if (currentEpoch !== expectedEpoch) return false;
        if (expectedEpoch !== null && next.epoch <= expectedEpoch) return false;
        if (expectedEpoch === null && next.epoch <= 0) return false;
        state[credentialId] = structuredClone(next);
        await writeState(state);
        return true;
      } finally {
        await unlink(lockPath).catch(() => {});
      }
    },
  };
}
