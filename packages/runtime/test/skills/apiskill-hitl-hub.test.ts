import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  API_SKILL_ERRORS, HITL_TASK_KINDS, HITL_TASK_STATUSES, HITL_HUB_DEFAULTS, HITL_DECISION_RULES,
  HITL_SERVER_DEFAULTS, createHitlHub, createHitlHttpServer, encodeHitlEvent,
} from '../../dist/skills/index.js';
import type { HitlEvent, HitlEventsOutcome, HitlHub, HitlOutcome, HitlTask } from '../../dist/skills/index.js';

type AnswerResult = { ok: true; duplicate?: boolean; task: HitlTask };
const asAnswer = (result: HitlOutcome): AnswerResult => result as AnswerResult;
const eventsResult = (result: HitlEventsOutcome): { ok: true; task: HitlTask; events: HitlEvent[] } =>
  result as { ok: true; task: HitlTask; events: HitlEvent[] };
const codeOf = (result: unknown): string | undefined => (result as { code?: string }).code;
type JsonBody = {
  code: string;
  tasks: Array<{ id: string }>;
  task: { id: string; status: string };
  accepted: boolean;
  duplicate: boolean;
};
const isCode = (code: string) => (err: unknown): boolean => (err as { code?: string }).code === code;
const { INPUT, HITL_TASK_UNKNOWN, HITL_CLOSED, HITL_REVISION_CONFLICT, HITL_ANSWER_INVALID,
  HITL_ANSWER_CONFLICT, HITL_EXPIRED, HITL_ROUTE_NOT_FOUND, HITL_INTERNAL } = API_SKILL_ERRORS;

const RELEASE: {
  kind: 'release';
  subjectDigest: string;
  title: string;
  prompt: { evaluation: { pass: boolean } };
  binding: { changeSetId: string };
  requestedBy: string;
} = {
  kind: 'release',
  subjectDigest: 'sha256:change-set-one',
  title: 'Release orders skill',
  prompt: { evaluation: { pass: true } },
  binding: { changeSetId: 'cs-1' },
  requestedBy: 'agent:planner',
};

function clock(start = 100) {
  let tick = start;
  const now = (): number => {
    tick += 1;
    return tick;
  };
  return { now, set: (value: number) => { tick = value; } };
}

function parseFrames(text: string) {
  return text.split('\n\n').filter((block) => block.trim() !== '').map((block) => {
    const fields: Record<string, string> = {};
    for (const line of block.split('\n')) {
      const colon = line.indexOf(':');
      fields[line.slice(0, colon)] = line.slice(colon + 1).trim();
    }
    return {
      id: fields.id as string,
      event: fields.event as string,
      data: JSON.parse(fields.data as string) as unknown,
    };
  });
}


interface HttpStreamClient {
  res: http.IncomingMessage;
  chunks: Buffer[];
  ended: boolean;
  error: Error | null;
  text(): string;
  done: Promise<void>;
}

function httpStream(url: string, headers: http.OutgoingHttpHeaders = {}): Promise<HttpStreamClient> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const client: HttpStreamClient = {
        res,
        chunks: [],
        ended: false,
        error: null,
        text() { return Buffer.concat(client.chunks).toString('utf8'); },
        done: undefined as unknown as Promise<void>,
      };
      client.done = new Promise<void>((done) => {
        res.on('data', (chunk: Buffer) => client.chunks.push(chunk));
        res.on('end', () => { client.ended = true; done(); });
        res.on('aborted', () => { client.error ??= new Error('aborted'); done(); });
        res.on('error', (error: Error) => { client.error = error; done(); });
      });
      res.pause();
      resolve(client);
    });
    req.on('error', reject);
  });
}

test('HITL_HUB validates configuration and refuses malformed tasks', () => {
  assert.deepEqual(HITL_TASK_KINDS, ['release', 'ask', 'authorization', 'credential-reauth']);
  assert.equal(Object.isFrozen(HITL_TASK_KINDS), true);
  assert.deepEqual(HITL_TASK_STATUSES, ['open', 'answered', 'cancelled', 'expired']);
  assert.equal(HITL_HUB_DEFAULTS.maxTasks, 512);
  assert.deepEqual(HITL_DECISION_RULES.release.allowed, ['approve', 'reject']);
  assert.deepEqual(HITL_DECISION_RULES.ask.reasonRequiredFor, ['answer', 'reject']);
  assert.deepEqual(HITL_DECISION_RULES.authorization.allowed, ['approve', 'reject']);
  assert.deepEqual(HITL_DECISION_RULES.authorization.reasonRequiredFor, ['reject']);

  for (const options of [null, [], 'x']) {
    assert.throws(() => createHitlHub(options), isCode(INPUT));
  }
  assert.throws(() => createHitlHub({ now: 5 }), isCode(INPUT));
  assert.throws(() => createHitlHub({ maxTasks: 0 }), isCode(INPUT));
  assert.throws(() => createHitlHub({ maxTasks: 1.5 }), isCode(INPUT));

  const hub = createHitlHub({ now: () => 1000, maxTasks: 2 });
  const badTasks: unknown[] = [
    null, [], 'x',
    {}, { kind: 'signoff', subjectDigest: 's' },
    { kind: 'release' }, { kind: 'release', subjectDigest: '  ' },
    { kind: 'release', subjectDigest: 's', prompt: 'x' },
    { kind: 'release', subjectDigest: 's', binding: [] },
    { kind: 'release', subjectDigest: 's', title: '' },
    { kind: 'release', subjectDigest: 's', title: 5 },
    { kind: 'release', subjectDigest: 's', requestedBy: '' },
    { kind: 'release', subjectDigest: 's', requestedBy: 5 },
    { kind: 'release', subjectDigest: 's', expiresAt: -1 },
    { kind: 'release', subjectDigest: 's', expiresAt: 1.5 },
    { kind: 'release', subjectDigest: 's', revision: 0 },
    { kind: 'release', subjectDigest: 's', revision: 1.5 },
  ];
  for (const task of badTasks) {
    assert.throws(() => hub.open(task as Parameters<HitlHub['open']>[0]), isCode(INPUT));
  }

  const first = hub.open({ kind: 'release', subjectDigest: 's' });
  assert.equal(first.title, 'release');
  assert.deepEqual(first.prompt, {});
  assert.deepEqual(first.binding, {});
  assert.equal(first.requestedBy, null);
  assert.equal(first.expiresAt, null);
  assert.equal(first.revision, 1);
  assert.equal(first.createdAt, 1000);
  // Opening the same (kind, subjectDigest) again folds onto the same task.
  const again = hub.open({ kind: 'release', subjectDigest: 's', title: 'another title' });
  assert.equal(again.id, first.id);
  assert.equal(again.title, 'release');
  // The same subjectDigest under another kind is a different task.
  const ask = hub.open({ kind: 'ask', subjectDigest: 's' });
  assert.notEqual(ask.id, first.id);
  assert.equal(ask.kind, 'ask');
  // A full hub refuses a third distinct task.
  assert.throws(() => hub.open({ kind: 'ask', subjectDigest: 'other' }), isCode(INPUT));

  // The default clock is Date.now(); the hub itself reads no other clock.
  const defaultHub = createHitlHub();
  const defaultTask = defaultHub.open({ kind: 'release', subjectDigest: 'sha256:default-clock' });
  assert.equal(Number.isInteger(defaultTask.createdAt), true);
});

test('HITL_HUB opens tasks with dense events, frozen snapshots, reads and filters', () => {
  const time = clock(100);
  const hub = createHitlHub({ now: time.now });

  const release = hub.open({
    ...RELEASE, expiresAt: 500, revision: 2,
  });
  assert.equal(Object.isFrozen(release), true);
  assert.equal(Object.isFrozen(release.prompt), true);
  assert.equal(Object.isFrozen(release.decisionSchema.allowed), true);
  assert.deepEqual(release, {
    id: release.id,
    kind: 'release',
    title: RELEASE.title,
    status: 'open',
    revision: 2,
    subjectDigest: RELEASE.subjectDigest,
    decisionSchema: { allowed: ['approve', 'reject'], reasonRequiredFor: ['reject'] },
    prompt: RELEASE.prompt,
    binding: RELEASE.binding,
    requestedBy: RELEASE.requestedBy,
    createdAt: 101,
    expiresAt: 500,
    answer: null,
    cancelReason: null,
  });
  assert.match(release.id, /^hitl_[0-9a-f]{12}$/);

  const opened = eventsResult(hub.events(release.id));
  assert.equal(opened.ok, true);
  assert.equal(opened.task.id, release.id);
  assert.equal(Object.isFrozen(opened.events), true);
  assert.equal(Object.isFrozen(opened.events[0]!), true);
  assert.equal(Object.isFrozen(opened.events[0]!.data), true);
  assert.deepEqual(opened.events.map((event) => [event.id, event.type]), [
    [1, 'RUN_STARTED'], [2, 'STATE_SNAPSHOT'], [3, 'CUSTOM'],
  ]);
  assert.deepEqual(opened.events[0]!.data, { revision: 2, kind: 'release' });
  assert.equal((opened.events[1]!.data as { snapshot: { id: string } }).snapshot.id, release.id);
  assert.deepEqual(opened.events[2]!.data, { name: 'on_interrupt', task: release });
  assert.equal(opened.events.every((event) => event.taskId === release.id && event.at >= 101), true);

  const replayed = eventsResult(hub.events(release.id, { after: 1 }));
  assert.deepEqual(replayed.events.map((event) => event.id), [2, 3]);
  assert.deepEqual(eventsResult(hub.events(release.id, { after: 3 })).events, []);
  assert.deepEqual(hub.events('missing'), { ok: false, code: HITL_TASK_UNKNOWN, message: 'no HITL task missing' });
  assert.deepEqual(hub.events(5 as unknown as string), { ok: false, code: HITL_TASK_UNKNOWN, message: 'no HITL task 5' });
  for (const options of [null, 'x']) {
    assert.throws(() => hub.events(release.id, options as unknown as Parameters<HitlHub['events']>[1]), isCode(INPUT));
  }
  assert.throws(() => hub.events(release.id, { after: -1 }), isCode(INPUT));
  assert.throws(() => hub.events(release.id, { after: 1.5 }), isCode(INPUT));

  const ask = hub.open({ kind: 'ask', subjectDigest: 'sha256:question-one' });
  assert.equal(ask.title, 'ask');
  assert.deepEqual(ask.decisionSchema, {
    allowed: ['answer', 'reject'], reasonRequiredFor: ['answer', 'reject'],
  });

  assert.equal(hub.get('missing'), null);
  assert.equal(hub.get(5 as unknown as string), null);
  assert.equal(hub.get(release.id)!.id, release.id);
  assert.equal(hub.get(ask.id)!.id, ask.id);

  assert.deepEqual(hub.list().map((task) => task.id), [release.id, ask.id]);
  assert.deepEqual(hub.list({ kind: 'ask' }).map((task) => task.id), [ask.id]);
  assert.deepEqual(hub.list({ status: 'open', kind: 'release' }).map((task) => task.id), [release.id]);
  assert.deepEqual(hub.list({ status: 'answered' }), []);
  for (const query of [null, 'x']) {
    assert.throws(() => hub.list(query as unknown as Parameters<HitlHub['list']>[0]), isCode(INPUT));
  }
  assert.throws(() => hub.list({ status: 'paused' }), isCode(INPUT));
  assert.throws(() => hub.list({ kind: 'signoff' }), isCode(INPUT));
});

test('HITL_HUB answers enforce revision, schema and idempotency before committing', () => {
  const hub = createHitlHub({ now: () => 200 });
  const release = hub.open(RELEASE);

  assert.equal(codeOf(hub.answer('missing', {})), HITL_TASK_UNKNOWN);
  assert.equal(codeOf(hub.answer(5 as unknown as string, {})), HITL_TASK_UNKNOWN);
  assert.equal(codeOf(hub.answer(release.id, null as unknown as Record<string, unknown>)), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.answer(release.id, { revision: 1 })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.answer(release.id, { answerId: '  ' })), HITL_ANSWER_INVALID);
  // Non-string verdict, by and reason normalize to empty values and are refused.
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a0', revision: 1, verdict: 5, by: 7, reason: 8,
  })), HITL_ANSWER_INVALID);
  // A revision mismatch is a conflict, not "act on the latest".
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a1', revision: 2, verdict: 'approve', by: 'alice',
  })), HITL_REVISION_CONFLICT);
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a2', revision: 1, verdict: 'answer', by: 'alice',
  })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a3', revision: 1, verdict: 'reject', by: 'alice',
  })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a4', revision: 1, verdict: 'reject', by: 'alice', reason: '  ',
  })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a5', revision: 1, verdict: 'approve', by: '  ',
  })), HITL_ANSWER_INVALID);
  // None of the refusals moved the task or appended an event.
  assert.equal(hub.get(release.id)!.status, 'open');
  assert.equal(eventsResult(hub.events(release.id)).events.length, 3);

  const accepted = asAnswer(hub.answer(release.id, {
    answerId: 'a6', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.duplicate, false);
  assert.equal(Object.isFrozen(accepted.task), true);
  assert.equal(accepted.task.status, 'answered');
  assert.deepEqual(accepted.task.answer, {
    answerId: 'a6', revision: 1, verdict: 'approve', by: 'alice', reason: null, at: 200,
  });
  const afterAnswer = eventsResult(hub.events(release.id)).events;
  assert.equal(afterAnswer.length, 6);
  assert.deepEqual(afterAnswer.slice(3).map((event) => [event.id, event.type]), [
    [4, 'STATE_DELTA'], [5, 'CUSTOM'], [6, 'RUN_FINISHED'],
  ]);
  assert.deepEqual(afterAnswer[3]!.data, {
    patch: [
      { op: 'replace', path: '/status', value: 'answered' },
      { op: 'replace', path: '/answer', value: accepted.task.answer },
    ],
  });
  assert.deepEqual(afterAnswer[4]!.data, { name: 'on_answer', answer: accepted.task.answer, task: accepted.task });
  assert.deepEqual(afterAnswer[5]!.data, { result: 'approve' });

  // Replaying the same answerId with the same payload folds without new events.
  const replay = asAnswer(hub.answer(release.id, {
    answerId: 'a6', revision: 1, verdict: 'approve', by: 'alice',
  }));
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.task.status, 'answered');
  assert.equal(eventsResult(hub.events(release.id)).events.length, 6);
  // The same answerId with a different payload is a conflict.
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a6', revision: 1, verdict: 'approve', by: 'bob',
  })), HITL_ANSWER_CONFLICT);
  // Any fresh answer on a closed task is refused.
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'a7', revision: 1, verdict: 'approve', by: 'bob',
  })), HITL_CLOSED);

  // An ask task requires a reason for both allowed verdicts.
  const ask = hub.open({ kind: 'ask', subjectDigest: 'sha256:question-two' });
  assert.equal(codeOf(hub.answer(ask.id, {
    answerId: 'q1', revision: 1, verdict: 'answer', by: 'alice',
  })), HITL_ANSWER_INVALID);
  const asked = asAnswer(hub.answer(ask.id, {
    answerId: 'q2', revision: 1, verdict: 'answer', by: 'alice', reason: 'use the sandbox endpoint',
  }));
  assert.equal(asked.ok, true);
  assert.equal(asked.duplicate, false);
  assert.equal(asked.task.answer!.reason, 'use the sandbox endpoint');
  assert.deepEqual(eventsResult(hub.events(ask.id)).events.at(-1)!.data, { result: 'answer' });

  const rejectTask = hub.open({ kind: 'release', subjectDigest: 'sha256:rejectable' });
  const rejected = asAnswer(hub.answer(rejectTask.id, {
    answerId: 'r1', revision: 1, verdict: 'reject', by: 'bob', reason: 'missing evaluation',
  }));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.task.answer!.verdict, 'reject');
  assert.equal(rejected.task.answer!.reason, 'missing evaluation');
});

test('HITL_HUB expiry fences late answers and leaves the expiry boundary answerable', () => {
  let current = 50;
  const hub = createHitlHub({ now: () => current });

  const expiring = hub.open({ ...RELEASE, subjectDigest: 'sha256:expiring', expiresAt: 100 });
  current = 100;
  const onTime = hub.answer(expiring.id, {
    answerId: 'on-time', revision: 1, verdict: 'approve', by: 'alice',
  });
  assert.equal(onTime.ok, true);

  current = 50;
  const late = hub.open({ ...RELEASE, subjectDigest: 'sha256:late', expiresAt: 100 });
  current = 101;
  const expired = hub.answer(late.id, {
    answerId: 'too-late', revision: 1, verdict: 'approve', by: 'alice',
  });
  assert.deepEqual(expired, { ok: false, code: HITL_EXPIRED, message: 'task expired at 100' });
  const expiredTask = hub.get(late.id)!;
  assert.equal(expiredTask.status, 'expired');
  assert.equal(expiredTask.answer, null);
  const events = eventsResult(hub.events(late.id)).events;
  assert.deepEqual(events.map((event) => [event.id, event.type]), [
    [7, 'RUN_STARTED'], [8, 'STATE_SNAPSHOT'], [9, 'CUSTOM'], [10, 'STATE_DELTA'], [11, 'RUN_FINISHED'],
  ]);
  assert.deepEqual(events[3]!.data, { patch: [{ op: 'replace', path: '/status', value: 'expired' }] });
  assert.deepEqual(events[4]!.data, { result: 'expired' });
  // A refused late answer consumes no answerId: the same answerId is now closed.
  assert.equal(codeOf(hub.answer(late.id, {
    answerId: 'too-late', revision: 1, verdict: 'approve', by: 'alice',
  })), HITL_CLOSED);
});

test('HITL_HUB cancels an open task once and validates the cancel body', () => {
  const hub = createHitlHub({ now: () => 300 });
  const release = hub.open({ ...RELEASE, subjectDigest: 'sha256:cancel-me' });

  assert.equal(codeOf(hub.cancel('missing')), HITL_TASK_UNKNOWN);
  assert.equal(codeOf(hub.cancel(5 as unknown as string)), HITL_TASK_UNKNOWN);
  for (const body of [null, 'x', 5]) {
    assert.equal(codeOf(hub.cancel(release.id, body as unknown as Parameters<HitlHub['cancel']>[1])), HITL_ANSWER_INVALID);
  }
  assert.equal(codeOf(hub.cancel(release.id, { by: '' })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.cancel(release.id, { by: 5 })), HITL_ANSWER_INVALID);
  assert.equal(codeOf(hub.cancel(release.id, { reason: 5 })), HITL_ANSWER_INVALID);
  assert.equal(hub.get(release.id)!.status, 'open');

  const cancelled = asAnswer(hub.cancel(release.id, { by: 'ops', reason: 'superseded' }));
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.task.status, 'cancelled');
  assert.deepEqual(cancelled.task.cancelReason, { by: 'ops', reason: 'superseded', at: 300 });
  const events = eventsResult(hub.events(release.id)).events;
  assert.deepEqual(events.slice(3).map((event) => [event.id, event.type, event.data]), [
    [4, 'STATE_DELTA', { patch: [{ op: 'replace', path: '/status', value: 'cancelled' }] }],
    [5, 'RUN_FINISHED', { result: 'cancelled' }],
  ]);
  assert.equal(codeOf(hub.cancel(release.id)), HITL_CLOSED);
  assert.equal(codeOf(hub.answer(release.id, {
    answerId: 'after-cancel', revision: 1, verdict: 'approve', by: 'alice',
  })), HITL_CLOSED);

  const bare = hub.open({ ...RELEASE, subjectDigest: 'sha256:cancel-bare' });
  const bareCancel = asAnswer(hub.cancel(bare.id, { by: null, reason: null }));
  assert.deepEqual(bareCancel.task.cancelReason, { by: null, reason: null, at: 300 });
  const explicit = hub.open({ ...RELEASE, subjectDigest: 'sha256:cancel-explicit' });
  assert.equal(hub.cancel(explicit.id).ok, true);
});

test('HITL_HUB notifies subscribers and isolates a throwing observer', () => {
  const hub = createHitlHub({ now: () => 400 });
  const release = hub.open({ ...RELEASE, subjectDigest: 'sha256:observed' });

  assert.throws(() => hub.subscribe(release.id, null as unknown as (event: HitlEvent) => void), isCode(INPUT));
  assert.throws(() => hub.subscribe('missing', () => {}), isCode(INPUT));
  assert.throws(() => hub.subscribe(5 as unknown as string, () => {}), isCode(INPUT));

  const seen: number[] = [];
  const off = hub.subscribe(release.id, (event) => seen.push(event.id));
  const offBroken = hub.subscribe(release.id, () => {
    throw new Error('observer failed');
  });
  const answered = hub.answer(release.id, {
    answerId: 'observe', revision: 1, verdict: 'approve', by: 'alice',
  });
  assert.equal(answered.ok, true);
  assert.deepEqual(seen, [4, 5, 6]);
  off();
  offBroken();
  const second = hub.open({ ...RELEASE, subjectDigest: 'sha256:observed-2' });
  assert.equal(hub.cancel(second.id).ok, true);
  assert.deepEqual(seen, [4, 5, 6]);
});

test('HITL_SERVER validates configuration and answers the REST routes over real HTTP', async () => {
  assert.equal(HITL_SERVER_DEFAULTS.host, '127.0.0.1');
  assert.equal(HITL_SERVER_DEFAULTS.port, 0);
  assert.equal(HITL_SERVER_DEFAULTS.maxBodyBytes, 65536);
  assert.equal(HITL_SERVER_DEFAULTS.streamHighWaterMark, 16384);
  assert.equal(HITL_SERVER_DEFAULTS.maxStreamPendingEvents, 64);
  assert.equal(HITL_SERVER_DEFAULTS.maxStreamPendingBytes, 1048576);
  assert.equal(typeof encodeHitlEvent({ id: 1, type: 'CUSTOM', data: { a: 1 } } as Parameters<typeof encodeHitlEvent>[0]), 'string');

  for (const options of [null, [], 'x']) {
    assert.throws(() => createHitlHttpServer(options), isCode(INPUT));
  }
  const hub = createHitlHub({ now: () => 1000 });
  const partial = {
    open() {}, get() {}, list() {}, answer() {}, cancel() {}, events() {},
  };
  assert.throws(() => createHitlHttpServer({}), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub: partial }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, host: '' }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, host: 5 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, port: -1 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, port: 70000 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, port: 1.5 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxBodyBytes: 0 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxBodyBytes: 1.5 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, streamHighWaterMark: 0 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, streamHighWaterMark: 1.5 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxStreamPendingEvents: 0 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxStreamPendingEvents: '4' }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxStreamPendingBytes: 0 }), isCode(INPUT));
  assert.throws(() => createHitlHttpServer({ hub, maxStreamPendingBytes: 2.5 }), isCode(INPUT));

  const release = hub.open(RELEASE);
  const ask = hub.open({ kind: 'ask', subjectDigest: 'sha256:question-three' });
  const server = createHitlHttpServer({ hub, maxBodyBytes: 4096 });
  try {
    const { host, port, url } = await server.listen();
    assert.equal(host, '127.0.0.1');
    assert.equal(url, `http://127.0.0.1:${port}`);
    await assert.rejects(() => server.listen());

    const getJson = async (path: string, init?: RequestInit): Promise<{ status: number; body: JsonBody }> => {
      const response = await fetch(`${url}${path}`, init);
      return { status: response.status, body: (await response.json()) as JsonBody };
    };

    // list, with and without filters
    const listed = await getJson('/hitl/tasks');
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.tasks.map((task) => task.id), [release.id, ask.id]);
    const filtered = await getJson('/hitl/tasks?status=open&kind=release');
    assert.deepEqual(filtered.body.tasks.map((task) => task.id), [release.id]);
    const badStatus = await getJson('/hitl/tasks?status=paused');
    assert.equal(badStatus.status, 400);
    assert.deepEqual(badStatus.body, { code: INPUT, message: 'unknown HITL status filter' });
    const badKind = await getJson('/hitl/tasks?kind=signoff');
    assert.equal(badKind.status, 400);
    assert.equal(badKind.body.code, INPUT);

    // get
    const got = await getJson(`/hitl/tasks/${release.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.task.id, release.id);
    const missing = await getJson('/hitl/tasks/hitl_000000000000');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, HITL_TASK_UNKNOWN);

    // malformed routes: wrong method, unknown path, undecodable path
    for (const [path, init] of [
      ['/nope', {}],
      ['/hitl', {}],
      ['/hitl/nope', {}],
      ['/hitl/tasks', { method: 'POST' }],
      [`/hitl/tasks/${release.id}`, { method: 'POST' }],
      [`/hitl/tasks/${release.id}/events`, { method: 'POST' }],
      [`/hitl/tasks/${release.id}/answers`, { method: 'GET' }],
      [`/hitl/tasks/${release.id}/cancel`, { method: 'GET' }],
      [`/hitl/tasks/${release.id}/unknown`, {}],
      [`/hitl/tasks/${release.id}/answers/extra`, { method: 'POST' }],
      ['/hitl/tasks/%E0%A4%A', {}],
    ] as Array<[string, RequestInit]>) {
      const refused = await getJson(path, init);
      assert.equal(refused.status, 404, path);
      assert.equal(refused.body.code, HITL_ROUTE_NOT_FOUND, path);
    }

    // answer: malformed body, unknown task, schema refusal, fresh 201, replay 200, conflict 409
    const malformed = await getJson(`/hitl/tasks/${release.id}/answers`, {
      method: 'POST', body: '{"answerId":',
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.body.code, HITL_ANSWER_INVALID);
    const emptyAnswer = await getJson(`/hitl/tasks/${release.id}/answers`, { method: 'POST' });
    assert.equal(emptyAnswer.status, 400);
    assert.equal(emptyAnswer.body.code, HITL_ANSWER_INVALID);
    const arrayAnswer = await getJson(`/hitl/tasks/${release.id}/answers`, {
      method: 'POST', body: '[1,2]',
    });
    assert.equal(arrayAnswer.status, 400);
    assert.equal(arrayAnswer.body.code, HITL_ANSWER_INVALID);
    const unknownAnswer = await getJson('/hitl/tasks/hitl_000000000000/answers', {
      method: 'POST', body: JSON.stringify({ answerId: 'x', revision: 1, verdict: 'approve', by: 'alice' }),
    });
    assert.equal(unknownAnswer.status, 404);
    assert.equal(unknownAnswer.body.code, HITL_TASK_UNKNOWN);
    const wrongRevision = await getJson(`/hitl/tasks/${release.id}/answers`, {
      method: 'POST', body: JSON.stringify({ answerId: 'x', revision: 2, verdict: 'approve', by: 'alice' }),
    });
    assert.equal(wrongRevision.status, 409);
    assert.equal(wrongRevision.body.code, HITL_REVISION_CONFLICT);
    const answerBody = JSON.stringify({ answerId: 'h1', revision: 1, verdict: 'approve', by: 'alice' });
    const answered = await getJson(`/hitl/tasks/${release.id}/answers`, { method: 'POST', body: answerBody });
    assert.equal(answered.status, 201);
    assert.equal(answered.body.accepted, true);
    assert.equal(answered.body.duplicate, false);
    assert.equal(answered.body.task.status, 'answered');
    const replayed = await getJson(`/hitl/tasks/${release.id}/answers`, { method: 'POST', body: answerBody });
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.duplicate, true);
    const conflict = await getJson(`/hitl/tasks/${release.id}/answers`, {
      method: 'POST',
      body: JSON.stringify({ answerId: 'h1', revision: 1, verdict: 'approve', by: 'bob' }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, HITL_ANSWER_CONFLICT);
    const closed = await getJson(`/hitl/tasks/${release.id}/answers`, {
      method: 'POST',
      body: JSON.stringify({ answerId: 'h2', revision: 1, verdict: 'approve', by: 'bob' }),
    });
    assert.equal(closed.status, 409);
    assert.equal(closed.body.code, HITL_CLOSED);

    // cancel: malformed JSON, bad field, unknown task, success, closed
    const badCancelJson = await getJson(`/hitl/tasks/${ask.id}/cancel`, { method: 'POST', body: '{' });
    assert.equal(badCancelJson.status, 400);
    assert.equal(badCancelJson.body.code, HITL_ANSWER_INVALID);
    const badCancelBy = await getJson(`/hitl/tasks/${ask.id}/cancel`, {
      method: 'POST', body: JSON.stringify({ by: 5 }),
    });
    assert.equal(badCancelBy.status, 400);
    assert.equal(badCancelBy.body.code, HITL_ANSWER_INVALID);
    const unknownCancel = await getJson('/hitl/tasks/hitl_000000000000/cancel', { method: 'POST' });
    assert.equal(unknownCancel.status, 404);
    assert.equal(unknownCancel.body.code, HITL_TASK_UNKNOWN);
    const cancelled = await getJson(`/hitl/tasks/${ask.id}/cancel`, {
      method: 'POST', body: JSON.stringify({ by: 'ops', reason: 'not needed' }),
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.task.status, 'cancelled');
    const cancelAgain = await getJson(`/hitl/tasks/${ask.id}/cancel`, { method: 'POST' });
    assert.equal(cancelAgain.status, 409);
    assert.equal(cancelAgain.body.code, HITL_CLOSED);
  } finally {
    await server.close();
  }
});

test('HITL_SERVER refuses an oversized body after draining the request stream', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const task = hub.open(RELEASE);
  const server = createHitlHttpServer({ hub, maxBodyBytes: 32 });
  try {
    const { port } = await server.listen();
    const body = await new Promise<string>((resolve) => {
      const pause = () => new Promise((tick) => setTimeout(tick, 10));
      const socket = net.connect(port, '127.0.0.1', async () => {
        const payload = JSON.stringify({ answerId: 'big', revision: 1, verdict: 'approve', by: 'alice' });
        socket.write(`POST /hitl/tasks/${task.id}/answers HTTP/1.1\r\n`
          + 'host: 127.0.0.1\r\nconnection: close\r\ncontent-type: application/json\r\n'
          + `content-length: ${Buffer.byteLength(payload)}\r\n\r\n`);
        socket.write(payload.slice(0, 20));
        await pause();
        socket.write(payload.slice(20, 40));
        await pause();
        socket.write(payload.slice(40));
        await pause();
        socket.end();
      });
      let raw = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { raw += chunk; });
      socket.on('end', () => resolve(raw));
    });
    assert.match(body, /^HTTP\/1\.1 413 /);
    assert.match(body, /"code":"E_API_SKILL_INPUT"/);
    assert.match(body, /"message":"request body exceeds maxBodyBytes"/);
    assert.equal(hub.get(task.id)!.status, 'open');
  } finally {
    await server.close();
  }
});

test('HITL_SERVER streams SSE events, replays from a cursor and ends on finite tasks', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const task = hub.open(RELEASE);
  const server = createHitlHttpServer({ hub });
  try {
    const { url } = await server.listen();

    // A live stream receives the replay, then the answer events, then ends.
    const live = await fetch(`${url}/hitl/tasks/${task.id}/events`);
    assert.equal(live.status, 200);
    assert.equal(live.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const answered = await fetch(`${url}/hitl/tasks/${task.id}/answers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answerId: 's1', revision: 1, verdict: 'approve', by: 'alice' }),
    });
    assert.equal(answered.status, 201);
    const frames = parseFrames(await live.text());
    assert.deepEqual(frames.map((frame) => [Number(frame.id), frame.event]), [
      [1, 'RUN_STARTED'], [2, 'STATE_SNAPSHOT'], [3, 'CUSTOM'],
      [4, 'STATE_DELTA'], [5, 'CUSTOM'], [6, 'RUN_FINISHED'],
    ]);
    assert.deepEqual(frames[5]!.data, {
      id: 6, type: 'RUN_FINISHED', taskId: task.id, at: 1000, data: { result: 'approve' },
    });
    assert.equal(encodeHitlEvent(frames[5]!.data as Parameters<typeof encodeHitlEvent>[0]).includes('event: RUN_FINISHED'), true);

    // A closed task replays only after the cursor and closes immediately.
    const header = await fetch(`${url}/hitl/tasks/${task.id}/events`, {
      headers: { 'last-event-id': '4' },
    });
    const headerFrames = parseFrames(await header.text());
    assert.deepEqual(headerFrames.map((frame) => Number(frame.id)), [5, 6]);
    const queryReplay = await fetch(`${url}/hitl/tasks/${task.id}/events?lastEventId=5`);
    assert.deepEqual(parseFrames(await queryReplay.text()).map((frame) => Number(frame.id)), [6]);
    const pastEnd = await fetch(`${url}/hitl/tasks/${task.id}/events`, {
      headers: { 'last-event-id': '99' },
    });
    assert.equal(await pastEnd.text(), '');

    // Invalid cursors, unknown tasks and an open task with no events left are distinct.
    for (const cursor of ['-1', 'abc', '1.5']) {
      const refused = await fetch(`${url}/hitl/tasks/${task.id}/events`, {
        headers: { 'last-event-id': cursor },
      });
      assert.equal(refused.status, 400);
      assert.equal(((await refused.json()) as { code: string }).code, HITL_ANSWER_INVALID);
    }
    const missing = await fetch(`${url}/hitl/tasks/hitl_000000000000/events`);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code: string }).code, HITL_TASK_UNKNOWN);
    const nothingNew = await fetch(`${url}/hitl/tasks/${task.id}/events?lastEventId=6`);
    assert.equal(await nothingNew.text(), '');

    // An open task whose client walks away cleans up its subscription; the
    // next answer still reaches a fresh stream, and the hub is intact.
    const openTask = hub.open({ kind: 'ask', subjectDigest: 'sha256:live-abort' });
    const controller = new AbortController();
    const aborted = await fetch(`${url}/hitl/tasks/${openTask.id}/events`, { signal: controller.signal });
    assert.equal(aborted.status, 200);
    const reader = aborted.body!.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    controller.abort();
    await reader.cancel().catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));
    const closedByServer = await fetch(`${url}/hitl/tasks/${openTask.id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ by: 'ops' }),
    });
    assert.equal(closedByServer.status, 200);
  } finally {
    await server.closeNow();
  }
});

test('HITL_SERVER ends active streams on close and isolates an internal failure', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const task = hub.open(RELEASE);
  const server = createHitlHttpServer({ hub });
  const streaming = await server.listen();
  const pending = await fetch(`${streaming.url}/hitl/tasks/${task.id}/events`);
  assert.equal(pending.status, 200);
  await server.close();
  assert.equal((await pending.text()).includes('RUN_STARTED'), true);

  // closeNow drops a live stream as well.
  const hub2 = createHitlHub({ now: () => 1000 });
  const task2 = hub2.open(RELEASE);
  const server2 = createHitlHttpServer({ hub: hub2 });
  try {
    const live = await server2.listen();
    const response = await fetch(`${live.url}/hitl/tasks/${task2.id}/events`);
    assert.equal(response.status, 200);
    await server2.closeNow();
    await assert.rejects(async () => {
      await response.text();
    });
  } finally {
    await server2.closeNow();
  }

  const failingHub = {
    open() {}, get() {}, list() { throw new Error('hub exploded'); },
    answer() {}, cancel() {}, events() {}, subscribe() {},
  };
  const failing = createHitlHttpServer({ hub: failingHub });
  try {
    const { url } = await failing.listen();
    const response = await fetch(`${url}/hitl/tasks`);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      code: HITL_INTERNAL, message: 'HITL server internal error',
    });
  } finally {
    await failing.close();
  }
});

test('HITL_SERVER bounds a slow SSE reader and flushes queued frames when the socket drains', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const task = hub.open({
    ...RELEASE,
    subjectDigest: 'sha256:slow-drain',
    prompt: { blob: 'x'.repeat(4000) },
  });
  const server = createHitlHttpServer({
    hub,
    streamHighWaterMark: 64,
    maxStreamPendingEvents: 8,
    maxStreamPendingBytes: 65536,
  });
  try {
    const { url } = await server.listen();
    const client = await httpStream(`${url}/hitl/tasks/${task.id}/events`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const answered = hub.answer(task.id, {
      answerId: 'slow-drain', revision: 1, verdict: 'approve', by: 'alice',
    });
    assert.equal(answered.ok, true);
    // Paused TCP reader: the queue holds the replay remainder and live events.
    assert.equal(client.ended, false);
    client.res.resume();
    await client.done;
    assert.equal(client.error, null);
    const frames = parseFrames(client.text());
    assert.deepEqual(frames.map((frame) => [Number(frame.id), frame.event]), [
      [1, 'RUN_STARTED'], [2, 'STATE_SNAPSHOT'], [3, 'CUSTOM'],
      [4, 'STATE_DELTA'], [5, 'CUSTOM'], [6, 'RUN_FINISHED'],
    ]);
    assert.deepEqual(frames[5]!.data, {
      id: 6, type: 'RUN_FINISHED', taskId: task.id, at: 1000, data: { result: 'approve' },
    });
  } finally {
    await server.closeNow();
  }
});

test('HITL_SERVER drops a reader that overflows the event or byte backlog and keeps the replay durable', async () => {
  const hub = createHitlHub({ now: () => 1000 });
  const task = hub.open({
    ...RELEASE,
    subjectDigest: 'sha256:slow-drop',
    prompt: { blob: 'y'.repeat(1200) },
  });
  assert.equal(hub.answer(task.id, {
    answerId: 'slow-drop', revision: 1, verdict: 'approve', by: 'alice',
  }).ok, true);

  const eventBound = createHitlHttpServer({
    hub, streamHighWaterMark: 64, maxStreamPendingEvents: 1, maxStreamPendingBytes: 1048576,
  });
  try {
    const { url } = await eventBound.listen();
    await assert.rejects(async () => {
      const response = await fetch(`${url}/hitl/tasks/${task.id}/events`);
      await response.text();
    });
  } finally {
    await eventBound.closeNow();
  }

  const byteBound = createHitlHttpServer({
    hub, streamHighWaterMark: 64, maxStreamPendingEvents: 8, maxStreamPendingBytes: 128,
  });
  try {
    const { url } = await byteBound.listen();
    await assert.rejects(async () => {
      const response = await fetch(`${url}/hitl/tasks/${task.id}/events`);
      await response.text();
    });
  } finally {
    await byteBound.closeNow();
  }

  // An open task whose replay overflows is dropped before subscribing; its
  // events stay in the hub and no subscription is retained.
  const openTask = hub.open({
    ...RELEASE,
    subjectDigest: 'sha256:slow-drop-open',
    prompt: { blob: 'z'.repeat(1200) },
  });
  const openOverflow = createHitlHttpServer({
    hub, streamHighWaterMark: 64, maxStreamPendingEvents: 1, maxStreamPendingBytes: 1048576,
  });
  try {
    const { url } = await openOverflow.listen();
    await assert.rejects(async () => {
      const response = await fetch(`${url}/hitl/tasks/${openTask.id}/events`);
      await response.text();
    });
    assert.equal(hub.get(openTask.id)!.status, 'open');
  } finally {
    await openOverflow.closeNow();
  }

  // The hub still holds every event: a normal reader replays the full closed task.
  const healthy = createHitlHttpServer({ hub });
  try {
    const { url } = await healthy.listen();
    const response = await fetch(`${url}/hitl/tasks/${task.id}/events`);
    const frames = parseFrames(await response.text());
    assert.deepEqual(frames.map((frame) => Number(frame.id)), [1, 2, 3, 4, 5, 6]);
  } finally {
    await healthy.closeNow();
  }
});
