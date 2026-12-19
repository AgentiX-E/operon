// Human-in-the-loop channels: scripted, and a real pending queue.
//
// The scripted channel proves the policy consumes answers; the queued channel
// proves a request really waits, times out and closes cleanly.

import { SandboxError, SANDBOX_ERRORS } from './errors.mjs';

export function scriptedChannel(answers) {
  const queue = [...answers];
  return {
    ask() {
      if (queue.length === 0) {
        throw new SandboxError(SANDBOX_ERRORS.HITL_EXHAUSTED, 'scripted HITL answers are exhausted');
      }
      return queue.shift();
    },
    remaining() {
      return queue.length;
    },
  };
}

export function queuedChannel({ timeoutMs = null } = {}) {
  const pending = new Map();
  let seq = 0;

  return {
    ask() {
      const id = `hitl-${++seq}`;
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, timer: null };
        if (timeoutMs !== null) {
          entry.timer = setTimeout(() => {
            pending.delete(id);
            reject(new SandboxError(SANDBOX_ERRORS.HITL_TIMEOUT, `HITL answer timed out: ${id}`));
          }, timeoutMs);
        }
        pending.set(id, entry);
      });
    },
    answer(id, decision) {
      const entry = pending.get(id);
      if (entry === undefined) return false;
      if (entry.timer !== null) clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve(decision);
      return true;
    },
    pending() {
      return [...pending.keys()];
    },
    close() {
      for (const [id, entry] of pending) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.reject(new SandboxError(SANDBOX_ERRORS.HITL_CLOSED, `HITL channel closed: ${id}`));
      }
      pending.clear();
    },
  };
}
