import test from 'node:test';
import assert from 'node:assert/strict';
import { SseDecoder, decodeSseStream, SSE_CONTENT_TYPE } from '../dist/index.js';
import type { SseFrame } from '../dist/index.js';
import { startServer } from './server.ts';

const bad = (value: unknown): never => value as never;
const asyncChunks = (items: readonly (string | Uint8Array)[]): AsyncIterable<string | Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    for (const item of items) yield item;
  },
});

test('decoder handles basics: comments, multi-line data, fields and defaults', () => {
  const d = new SseDecoder();
  assert.equal(SSE_CONTENT_TYPE, 'text/event-stream');
  const frames = d.push([
    ': a comment',
    'event: state_delta',
    'id: 7',
    'data: {"a":1}',
    'data: second line',
    '',
    '',
  ].join('\n'));
  assert.deepEqual(frames, [{ id: '7', event: 'state_delta', data: '{"a":1}\nsecond line' }]);
  assert.equal(d.lastEventId, '7');
  assert.equal(d.retry, null);

  const simple = d.push('data: one space\n\ndata:  two spaces\n\n');
  assert.deepEqual(simple, [
    { id: '7', event: 'message', data: 'one space' },
    { id: '7', event: 'message', data: ' two spaces' },
  ]);
});

test('decoder obeys the id, retry and empty-data rules', () => {
  const d = new SseDecoder();
  // A `data:` field with an empty value is still a data field: the buffer holds
  // one newline, so the blank line dispatches an event with empty data.
  assert.deepEqual(d.push('data: \n\n'), [{ id: '', event: 'message', data: '' }]);
  const frames = d.push('id: 1\nretry: 2500\nretry: nope\nid: bad\0id\nunknown: x\n\ndata: kept\n\n');
  assert.deepEqual(frames, [{ id: '1', event: 'message', data: 'kept' }]);
  assert.equal(d.retry, 2500);
  const reset = d.push('id:\ndata: after reset\n\n');
  assert.deepEqual(reset, [{ id: '', event: 'message', data: 'after reset' }]);
  assert.equal(d.lastEventId, '');
  assert.deepEqual(d.push('data:no-colon-field\ndata\n\n'), [{ id: '', event: 'message', data: 'no-colon-field\n' }]);
});

test('decoder splits CRLF, CR and LF across chunk boundaries and strips a BOM', () => {
  const d = new SseDecoder();
  assert.deepEqual(d.push('\uFEFFdata: a\r'), []);
  assert.deepEqual(d.push('\n\r\n'), [{ id: '', event: 'message', data: 'a' }]);
  // The second CR may be the first half of a CRLF, so its line is held until
  // the next character arrives.
  assert.deepEqual(d.push('data: b\r\r'), []);
  assert.deepEqual(d.push('data: c\n\n'), [
    { id: '', event: 'message', data: 'b' },
    { id: '', event: 'message', data: 'c' },
  ]);
  const bytes = new TextEncoder().encode('data: split \u00e9\n\n');
  const first = d.push(bytes.slice(0, 5));
  assert.deepEqual(first, []);
  const rest = d.push(bytes.slice(5));
  assert.deepEqual(rest, [{ id: '', event: 'message', data: 'split \u00e9' }]);
  assert.throws(() => d.push(bad(42)), TypeError);
});

test('end discards an event with no terminating blank line and flushes the decoder', () => {
  const d = new SseDecoder();
  assert.deepEqual(d.push('data: tail'), []);
  assert.deepEqual(d.end(), []);
  const e = new SseDecoder();
  assert.deepEqual(e.push('data: tail\r'), []);
  assert.deepEqual(e.end(), []);
  const f = new SseDecoder();
  assert.deepEqual(f.push('data: done\n\n'), [{ id: '', event: 'message', data: 'done' }]);
  assert.deepEqual(f.end(), []);
});

test('decodeSseStream consumes an async stream and reports counts', async () => {
  const chunks = ['id: 1\nevent: state_snapshot\ndata: {"lsn":1}\n\n', 'id: 2\ndata: {"seq":2}\n\n'];
  const seen: SseFrame[] = [];
  const summary = await decodeSseStream(asyncChunks(chunks), (frame) => seen.push(frame));
  assert.equal(seen.length, 2);
  assert.equal(summary.count, 2);
  assert.equal(summary.lastEventId, '2');
  assert.equal(summary.retry, null);
  const silent = await decodeSseStream(asyncChunks(['data: x\n\n']));
  assert.equal(silent.count, 1);
});

test('decodeSseStream works over a real HTTP body', async () => {
  const server = await startServer(async () => ({
    status: 200,
    raw: 'id: 3\nevent: state_delta\ndata: {"seq":3}\n\nretry: 100\ndata: tail\n\n',
    headers: { 'content-type': 'text/event-stream' },
  }));
  try {
    const response = await fetch(`${server.url}/stream`);
    const frames: SseFrame[] = [];
    const summary = await decodeSseStream(response.body as unknown as AsyncIterable<Uint8Array>, (f) => frames.push(f));
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.event, 'state_delta');
    assert.equal(frames[1]!.data, 'tail');
    assert.equal(summary.retry, 100);
  } finally {
    await server.close();
  }
});
