// Synchronising review drafts with the gateway's per-user draft route.
//
// The local draft store stays the synchronous source the UI reads, so a
// profile that denies storage or a network that is down still loses nothing.
// Every local save or discard is mirrored to POST /gateway/drafts through one
// serial queue, so a burst of keystrokes can never arrive out of order. On
// startup `pull()` merges the server's entries over local storage: a draft
// written in another session or device reappears, while a local-only draft is
// never erased.

import { PLAYGROUND_ERRORS, fail } from './errors.mjs';
import {
  createReviewDrafts, draftKey, replyDraftKey, threadDraftKey, pendingDraftKey,
} from './review.mjs';

export const DRAFT_SYNC_PATH = '/gateway/drafts';
export const DRAFT_SYNC_KEY_MAX = 240;
export const DRAFT_SYNC_VALUE_MAX = 262144;
const DRAFT_SYNC_KEY = /^operon\.review\.[A-Za-z0-9._:%~!*'()-]+$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validEntryKey = (key) => key.length <= DRAFT_SYNC_KEY_MAX && DRAFT_SYNC_KEY.test(key);

export function createSyncedReviewDrafts(options = {}) {
  if (!isPlainObject(options)) fail(PLAYGROUND_ERRORS.VIEW, 'synced draft options are an object');
  const { storage, transport, onError = null } = options;
  if (!isPlainObject(transport) || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'synced drafts need a transport with request');
  }
  if (onError !== null && typeof onError !== 'function') {
    fail(PLAYGROUND_ERRORS.VIEW, 'a sync error reporter is a function');
  }
  const local = createReviewDrafts({ storage });

  let chain = Promise.resolve();

  function enqueue(body) {
    chain = chain.then(
      () => transport.request({ method: 'POST', path: DRAFT_SYNC_PATH, body }),
    ).then(
      () => undefined,
      (error) => {
        if (onError === null) return;
        try {
          onError(error);
        } catch {
          // A failing reporter must not stall later writes.
        }
      },
    );
  }

  function mirror(key) {
    let raw;
    try {
      raw = storage.getItem(key);
    } catch {
      // An unreadable local store leaves the server aligned with its last
      // acknowledged state instead of guessing a delete.
      return;
    }
    if (typeof raw === 'string') enqueue({ op: 'set', key, value: raw });
    else enqueue({ op: 'delete', key });
  }

  async function pull() {
    const response = await transport.request({
      method: 'POST', path: DRAFT_SYNC_PATH, body: { op: 'list' },
    });
    if (!isPlainObject(response) || !isPlainObject(response.entries)
      || !isPlainObject(response.tombstones) || !Number.isInteger(response.revision)
      || response.revision < 0) {
      fail(PLAYGROUND_ERRORS.RESPONSE, 'a drafts response carries revision, entries and tombstones');
    }
    const entries = Object.entries(response.entries);
    const tombstones = Object.entries(response.tombstones);
    for (const [key, value] of entries) {
      if (!validEntryKey(key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry key is a bounded review draft key', { key });
      }
      if (typeof value !== 'string') {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry value is a string', { key });
      }
      if (value.length > DRAFT_SYNC_VALUE_MAX) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry value is bounded', { key });
      }
    }
    for (const [key, rev] of tombstones) {
      if (!validEntryKey(key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft tombstone key is a bounded review draft key', { key });
      }
      if (!Number.isInteger(rev) || rev < 1 || rev > response.revision) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft tombstone revision is a positive integer within the snapshot', { key });
      }
      if (Object.hasOwn(response.entries, key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft key is either live or removed, not both', { key });
      }
    }
    for (const [key, value] of entries) {
      try {
        storage.setItem(key, value);
      } catch {
        fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the write');
      }
    }
    for (const [key] of tombstones) {
      try {
        storage.removeItem(key);
      } catch {
        fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the removal');
      }
    }
    return entries.length + tombstones.length;
  }

  return Object.freeze({
    ...local,
    save(input) {
      local.save(input);
      mirror(draftKey(input));
    },
    discard(ref) {
      local.discard(ref);
      mirror(draftKey(ref));
    },
    saveReply(input) {
      local.saveReply(input);
      mirror(replyDraftKey(input, input.threadId));
    },
    discardReply(ref, threadId) {
      local.discardReply(ref, threadId);
      mirror(replyDraftKey(ref, threadId));
    },
    saveThread(input) {
      local.saveThread(input);
      mirror(threadDraftKey(input, input.file, input.line));
    },
    discardThread(ref, file, line) {
      local.discardThread(ref, file, line);
      mirror(threadDraftKey(ref, file, line));
    },
    savePending(input) {
      local.savePending(input);
      mirror(pendingDraftKey(input));
    },
    discardPending(ref) {
      local.discardPending(ref);
      mirror(pendingDraftKey(ref));
    },
    pull,
    idle: () => chain,
  });
}
