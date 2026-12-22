import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLUSTER_ERRORS, parseCursor, resumeEvents, encodeSseFrame, encodeSseEvents,
} from '../dist/index.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;

const events = [
  { seq: 1, type: 'run.step', data: { id: 's1' } },
  { seq: 2, type: 'run.step', data: { id: 's2' } },
  { seq: 4, type: 'run.finished', data: { ok: true } },
];

test('parseCursor accepts absent or decimal Last-Event-ID and refuses anything else', () => {
  assert.equal(parseCursor({}), null);
  assert.equal(parseCursor({ 'Last-Event-ID': '0' }), 0);
  assert.equal(parseCursor({ 'last-event-id': '17' }), 17);
  assert.equal(parseCursor({ 'last-event-id': ['3', '4'] }), 3);
  assert.throws(() => parseCursor({ 'last-event-id': '' }), (err) => codeOf(err) === CLUSTER_ERRORS.CURSOR_INVALID);
  assert.throws(() => parseCursor({ 'last-event-id': '-1' }), (err) => codeOf(err) === CLUSTER_ERRORS.CURSOR_INVALID);
  assert.throws(() => parseCursor({ 'last-event-id': 'abc' }), (err) => codeOf(err) === CLUSTER_ERRORS.CURSOR_INVALID);
});

test('resumeEvents filters strictly after the cursor and validates ordering', () => {
  assert.equal(resumeEvents(events, null).length, 3);
  assert.deepEqual(resumeEvents(events, 1).map((e) => e.seq), [2, 4]);
  assert.deepEqual(resumeEvents(events, 4).map((e) => e.seq), []);
  assert.throws(() => resumeEvents('nope', 0), (err) => codeOf(err) === CLUSTER_ERRORS.STREAM_EVENTS);
  assert.throws(() => resumeEvents([null], 0), (err) => codeOf(err) === CLUSTER_ERRORS.STREAM_EVENTS);
  assert.throws(() => resumeEvents([{ seq: -1, type: 'x' }], 0), (err) => codeOf(err) === CLUSTER_ERRORS.STREAM_EVENTS);
  assert.throws(() => resumeEvents([{ seq: 1, type: '' }], 0), (err) => codeOf(err) === CLUSTER_ERRORS.STREAM_EVENTS);
  assert.throws(() => resumeEvents([{ seq: 2, type: 'a' }, { seq: 2, type: 'b' }], 0),
    (err) => codeOf(err) === CLUSTER_ERRORS.STREAM_EVENTS);
});

test('SSE frames carry the sequence as id and serialize data', () => {
  assert.equal(encodeSseFrame({ seq: 3, type: 'state_delta', data: { n: 1 } }),
    'id: 3\nevent: state_delta\ndata: {"n":1}\n\n');
  assert.equal(encodeSseFrame({ seq: 4, type: 'end' }), 'id: 4\nevent: end\ndata: null\n\n');
  assert.equal(encodeSseEvents(events.slice(0, 2)),
    'id: 1\nevent: run.step\ndata: {"id":"s1"}\n\nid: 2\nevent: run.step\ndata: {"id":"s2"}\n\n');
  assert.equal(encodeSseEvents([]), '');
});
