import test from 'node:test';
import assert from 'node:assert/strict';
import { ingest, candidateFromResource, INGEST_KINDS, IngestError } from '../../dist/skills/ingest.js';

const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

test('ingest extracts deterministic chunks for each of the four kinds', () => {
  assert.deepEqual([...INGEST_KINDS], ['document', 'video', 'code', 'ops']);
  assert.throws(() => ingest({ kind: 'pdf' }), (e) => e instanceof IngestError && e.code === 'E_INGEST_KIND');
  assert.throws(() => ingest({ text: 1 } as unknown as Parameters<typeof ingest>[0]), (e) => codeOf(e) === 'E_INGEST_TEXT');
  assert.throws(() => ingest({ text: '   ' }), (e) => codeOf(e) === 'E_INGEST_EMPTY');
  assert.throws(() => ingest(), (e) => codeOf(e) === 'E_INGEST_EMPTY');

  const doc = ingest({
    kind: 'document',
    source: 'file://guide.md',
    text: '# 退款\n\n流程说明\n\n## 额度\n上限校验',
  });
  assert.equal(doc.kind, 'document');
  assert.equal(doc.title, '退款');
  assert.equal(doc.chunks.length, 2);
  assert.deepEqual(doc.chunks[0]!.steps, [{ op: '退款' }]);
  assert.equal(doc.chunks[1]!.heading, '额度');
  assert.equal(doc.chunks[1]!.text, '上限校验');
  assert.match(doc.digest, /^[0-9a-f]{64}$/);
  assert.equal(doc.id, `res-${doc.digest.slice(0, 12)}`);
  assert.equal(Object.isFrozen(doc), true);
  assert.equal(Object.isFrozen(doc.chunks), true);
  assert.equal(Object.isFrozen(doc.chunks[0]!.steps), true);
  assert.deepEqual(ingest({ text: 'plain body' }).chunks.length, 1);
  assert.equal(ingest({ text: 'plain body' }).title, 'document');
  assert.deepEqual(ingest({ kind: 'document', text: '## A\nx\n## B\ny' }).chunks.length, 2);

  const code = ingest({ kind: 'code', source: 'file://a.js', text: 'export function fetchIt() {}\nclass Box {}\nconst x = 1;\nfunction fetchIt() {}' });
  assert.deepEqual(code.chunks.map((c) => c.heading), ['fetchIt', 'Box', 'x']);
  assert.deepEqual(code.chunks[0]!.steps, [{ op: 'call', tool: 'fetchIt' }]);

  const video = ingest({ kind: 'video', text: '00:01 open menu: click 文件\n00:12 save: press Ctrl+S\nplain line' });
  assert.equal(video.chunks.length, 3);
  assert.deepEqual(video.chunks[0]!.steps, [{ op: 'act', action: 'click 文件', label: 'open menu' }]);
  assert.equal(video.chunks[1]!.heading, 'action-1');
  assert.deepEqual(video.chunks[2]!.steps, [{ op: 'act', action: 'plain line', label: 'plain line' }]);

  const ops = ingest({ kind: 'ops', text: 'event: order.created\nrefund issued' });
  assert.equal(ops.chunks.length, 2);
  assert.deepEqual(ops.chunks[0]!.steps, [{ op: 'run', event: 'order-created' }]);
  assert.deepEqual(ops.chunks[1]!.steps, [{ op: 'run', event: 'refund-issued' }]);
});

test('candidateFromResource derives a gated candidate skill', () => {
  const res = ingest({ kind: 'document', text: '# 流程\n步骤' });
  const candidate = candidateFromResource(res);
  assert.deepEqual(candidate.path, ['流程']);
  assert.equal(candidate.name, '流程');
  assert.deepEqual(candidate.steps, [{ op: '流程' }]);
  assert.deepEqual(candidate.resources, [res.digest]);
  const custom = candidateFromResource(res, { path: ['a', 'b'] });
  assert.deepEqual(custom.path, ['a', 'b']);
  assert.equal(candidateFromResource(ingest({ kind: 'video', text: 'plain' })).path![0], 'actions');
});


test('ingest covers heading-only documents, punctuation headings, and code with no signatures', () => {
  const headingOnly = ingest({ text: '# Title' });
  assert.equal(headingOnly.chunks.length, 1);
  assert.equal(headingOnly.chunks[0]!.text, '');
  assert.deepEqual(headingOnly.chunks[0]!.steps, []);

  const punctuation = ingest({ text: '# ---\nbody' });
  assert.deepEqual(punctuation.chunks[0]!.steps, [{ op: 'step' }]);

  const emptyCode = ingest({ kind: 'code', source: 'file://empty.js', text: 'nothing here' });
  assert.equal(emptyCode.chunks.length, 0);
  assert.equal(emptyCode.title, 'file://empty.js');
});

test('ingest handles parser edge cases without backtracking regexes', () => {
  // slug: leading, trailing and repeated separators collapse; punctuation-only falls back
  assert.deepEqual(ingest({ text: '# plain body\nbody' }).chunks[0]!.steps, [{ op: 'plain-body' }]);
  assert.deepEqual(ingest({ text: '# -- Foo, Bar! --\nbody' }).chunks[0]!.steps, [{ op: 'foo-bar' }]);
  // headings: seven hashes, no whitespace, and bare hash are body text, not headings
  const notHeadings = ingest({ text: '####### seven\n#NoSpace\n# \nbody' });
  assert.equal(notHeadings.chunks.length, 1);
  assert.equal(notHeadings.chunks[0]!.heading, 'document');
  // heading with extra spacing is trimmed
  assert.equal(ingest({ text: '##   spaced\ntext' }).chunks[0]!.heading, 'spaced');

  // code: export async, export const, async class, indented, identifiers with $ and digits
  const code = ingest({
    kind: 'code',
    text: [
      'export async function runTask() {}',
      'export const value = 1;',
      'async class Box2 {}',
      '  let $x_1 = 2;',
      'function 中文() {}',
      'export',
      'let',
      'function   ',
      'let solo',
    ].join('\n'),
  });
  assert.deepEqual(code.chunks.map((c) => c.heading), ['runTask', 'value', 'Box2', '$x_1', 'solo']);

  // video: spaces around colons, leading colon, trailing colon, timestamp-only line
  const video = ingest({
    kind: 'video',
    text: ['00:05  a : b : c', '00:06 :lead', '00:07 save:', '00:08'].join('\n'),
  });
  assert.deepEqual(video.chunks[0]!.steps, [{ op: 'act', action: 'b: c', label: 'a' }]);
  assert.deepEqual(video.chunks[1]!.steps, [{ op: 'act', action: 'lead', label: '' }]);
  assert.deepEqual(video.chunks[2]!.steps, [{ op: 'act', action: '', label: 'save' }]);
  assert.deepEqual(video.chunks[3]!.steps, [{ op: 'act', action: '', label: '' }]);
});
