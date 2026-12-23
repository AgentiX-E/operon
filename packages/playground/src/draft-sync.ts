// Synchronising review drafts with the gateway's per-user draft route.
//
// The local draft store stays the synchronous source the UI reads, so a
// profile that denies storage or a network that is down still loses nothing.
// Every local save or discard is mirrored to POST /gateway/drafts through one
// serial queue, so a burst of keystrokes can never arrive out of order. On
// startup `pull()` merges the server's entries over local storage: a draft
// written in another session or device reappears, while a local-only draft is
// never erased.
//
// A mirror write can be lost between the local save and the server ack (an
// offline network, or a reload that cancels the in-flight request). The key
// stays in a dirty journal until its mirror is acknowledged; `pull()` drains
// the mirror queue first, keeps dirty keys local instead of letting a stale
// server snapshot or tombstone overwrite them, and mirrors them again so the
// server converges on the local value.

import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isInteger, isPlainObject, isUnknownArray } from './guards.js';
import {
  createReviewDrafts, draftKey, noteDraftKey, replyDraftKey, threadDraftKey, pendingDraftKey,
} from './review.js';
import type {
  DraftStorage, ReviewDraftRef, ReviewPendingItem, SyncedReviewDrafts, SyncedReviewDraftsOptions, Transport,
} from './types.js';

export const DRAFT_SYNC_PATH = '/gateway/drafts';
export const DRAFT_SYNC_KEY_MAX = 240;
export const DRAFT_SYNC_VALUE_MAX = 262144;
const DRAFT_SYNC_KEY = /^operon\.review\.[A-Za-z0-9._:%~!*'()-]+$/;
const DRAFT_SYNC_JOURNAL_KEY = 'operon.review.sync.journal.v1';

const validEntryKey = (key: string): boolean => key.length <= DRAFT_SYNC_KEY_MAX && DRAFT_SYNC_KEY.test(key);

export function createSyncedReviewDrafts(options: SyncedReviewDraftsOptions): SyncedReviewDrafts {
  const raw: unknown = options;
  if (!isPlainObject(raw)) fail(PLAYGROUND_ERRORS.VIEW, 'synced draft options are an object');
  const { storage, transport, onError = null, journal = null } = raw;
  if (!isPlainObject(transport) || typeof transport.request !== 'function') {
    fail(PLAYGROUND_ERRORS.CONFIG, 'synced drafts need a transport with request');
  }
  if (onError !== null && typeof onError !== 'function') {
    fail(PLAYGROUND_ERRORS.VIEW, 'a sync error reporter is a function');
  }
  if (journal !== null && (!isPlainObject(journal) || typeof journal.getItem !== 'function'
    || typeof journal.setItem !== 'function' || typeof journal.removeItem !== 'function')) {
    fail(PLAYGROUND_ERRORS.CONFIG, 'a draft sync journal provides getItem, setItem and removeItem');
  }
  const local = createReviewDrafts({ storage: storage as DraftStorage });
  const store = storage as DraftStorage;
  const client = transport as unknown as Pick<Transport, 'request'>;
  const reporter = onError as ((error: unknown) => void) | null;
  const journalStore = journal as DraftStorage | null;

  let chain: Promise<void> = Promise.resolve();
  const dirty = new Set<string>();
  const inFlight = new Map<string, number>();

  // The journal is auxiliary: a profile that denies or corrupts it still gets
  // in-memory dirty tracking for this page, never a failed draft store.
  function readDirty(): void {
    if (journalStore === null) return;
    let rawJournal: unknown;
    try {
      rawJournal = journalStore.getItem(DRAFT_SYNC_JOURNAL_KEY);
    } catch {
      return;
    }
    if (typeof rawJournal !== 'string') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJournal);
    } catch {
      return;
    }
    if (!isUnknownArray(parsed)) return;
    for (const key of parsed) {
      if (typeof key === 'string' && validEntryKey(key)) dirty.add(key);
    }
  }

  function writeDirty(): void {
    if (journalStore === null) return;
    try {
      if (dirty.size === 0) journalStore.removeItem(DRAFT_SYNC_JOURNAL_KEY);
      else journalStore.setItem(DRAFT_SYNC_JOURNAL_KEY, JSON.stringify([...dirty].sort()));
    } catch {
      // A denied journal keeps the dirty set in memory for this page.
    }
  }

  readDirty();

  function markDirty(key: string): void {
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    if (!dirty.has(key)) {
      dirty.add(key);
      writeDirty();
    }
  }

  function settle(key: string, acknowledged: boolean): void {
    const left = inFlight.get(key)! - 1;
    if (left <= 0) inFlight.delete(key);
    else inFlight.set(key, left);
    if (acknowledged && left <= 0 && dirty.has(key)) {
      dirty.delete(key);
      writeDirty();
    }
  }

  function enqueue(body: Record<string, unknown>, key: string): void {
    chain = chain
      .then(() => client.request({ method: 'POST', path: DRAFT_SYNC_PATH, body }))
      .then(
        () => { settle(key, true); },
        (error: unknown) => {
          settle(key, false);
          if (reporter === null) return;
          try {
            reporter(error);
          } catch {
            // A failing reporter must not stall later writes.
          }
        },
      );
  }

  function mirror(key: string): void {
    let rawValue: unknown;
    try {
      rawValue = store.getItem(key);
    } catch {
      // An unreadable local store leaves the server aligned with its last
      // acknowledged state instead of guessing a delete.
      return;
    }
    const body: Record<string, unknown> = typeof rawValue === 'string'
      ? { op: 'set', key, value: rawValue }
      : { op: 'delete', key };
    markDirty(key);
    enqueue(body, key);
  }

  async function pull(): Promise<number> {
    // A list that raced ahead of an in-flight mirror would return the older
    // server value and lose the local write.
    await chain;
    const response = await client.request({
      method: 'POST', path: DRAFT_SYNC_PATH, body: { op: 'list' },
    });
    if (!isPlainObject(response) || !isPlainObject(response.entries)
      || !isPlainObject(response.tombstones) || !isInteger(response.revision)
      || response.revision < 0) {
      fail(PLAYGROUND_ERRORS.RESPONSE, 'a drafts response carries revision, entries and tombstones');
    }
    const revision = response.revision;
    const liveEntries: [string, string][] = [];
    for (const [key, value] of Object.entries(response.entries)) {
      if (!validEntryKey(key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry key is a bounded review draft key', { key });
      }
      if (typeof value !== 'string') {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry value is a string', { key });
      }
      if (value.length > DRAFT_SYNC_VALUE_MAX) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft entry value is bounded', { key });
      }
      liveEntries.push([key, value]);
    }
    const liveTombstones: [string, number][] = [];
    for (const [key, rev] of Object.entries(response.tombstones)) {
      if (!validEntryKey(key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft tombstone key is a bounded review draft key', { key });
      }
      if (!isInteger(rev) || rev < 1 || rev > revision) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft tombstone revision is a positive integer within the snapshot', { key });
      }
      if (Object.hasOwn(response.entries, key)) {
        fail(PLAYGROUND_ERRORS.RESPONSE, 'a draft key is either live or removed, not both', { key });
      }
      liveTombstones.push([key, rev]);
    }
    let applied = 0;
    for (const [key, value] of liveEntries) {
      if (dirty.has(key)) continue;
      try {
        store.setItem(key, value);
      } catch {
        fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the write');
      }
      applied += 1;
    }
    for (const [key] of liveTombstones) {
      if (dirty.has(key)) continue;
      try {
        store.removeItem(key);
      } catch {
        fail(PLAYGROUND_ERRORS.VIEW, 'draft storage refused the removal');
      }
      applied += 1;
    }
    for (const key of [...dirty].sort()) mirror(key);
    return applied;
  }

  return Object.freeze({
    ...local,
    save(input: ReviewDraftRef & { draft: string }): void {
      local.save(input);
      mirror(draftKey(input));
    },
    discard(ref: ReviewDraftRef): void {
      local.discard(ref);
      mirror(draftKey(ref));
    },
    saveNote(input: ReviewDraftRef & { draft: string }): void {
      local.saveNote(input);
      mirror(noteDraftKey(input));
    },
    discardNote(ref: ReviewDraftRef): void {
      local.discardNote(ref);
      mirror(noteDraftKey(ref));
    },
    saveReply(input: ReviewDraftRef & { threadId: string; draft: string }): void {
      local.saveReply(input);
      mirror(replyDraftKey(input, input.threadId));
    },
    discardReply(ref: ReviewDraftRef, threadId: string): void {
      local.discardReply(ref, threadId);
      mirror(replyDraftKey(ref, threadId));
    },
    saveThread(input: ReviewDraftRef & { file: string; line: number; draft: string }): void {
      local.saveThread(input);
      mirror(threadDraftKey(input, input.file, input.line));
    },
    discardThread(ref: ReviewDraftRef, file: string, line: number): void {
      local.discardThread(ref, file, line);
      mirror(threadDraftKey(ref, file, line));
    },
    savePending(input: ReviewDraftRef & { items: readonly ReviewPendingItem[] }): void {
      local.savePending(input);
      mirror(pendingDraftKey(input));
    },
    discardPending(ref: ReviewDraftRef): void {
      local.discardPending(ref);
      mirror(pendingDraftKey(ref));
    },
    pull,
    idle: () => chain,
  });
}
