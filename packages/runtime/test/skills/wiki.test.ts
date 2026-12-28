import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize, buildIndex, search, SkillWiki, AliasLedger, BM25_K1, BM25_B, PATH_PRIOR,
} from '../../dist/skills/wiki.js';

const codeOf = (value: unknown): string | undefined => (value as { code?: string }).code;
const chainOf = (value: unknown): string[] => (value as { chain: string[] }).chain;

test('tokenize and BM25 indexing are deterministic', () => {
  assert.deepEqual(tokenize('Hello, World_2 退款 额度'), ['hello', 'world_2', '退款', '额度']);
  assert.deepEqual(tokenize(null), []);
  assert.equal(BM25_K1, 1.2);
  assert.equal(BM25_B, 0.75);
  assert.equal(PATH_PRIOR, 0.75);

  const empty = buildIndex([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.avgdl, 0);
  assert.deepEqual(search(empty, 'x'), []);
  assert.deepEqual(search(null, 'x'), []);
  assert.deepEqual(search(empty, '   '), []);

  const docs = [
    { digest: 'd1', path: ['退款', '额度'], name: '上限校验', steps: [{ op: 'fetch', description: '额度' }, { op: 'verify' }] },
    { digest: 'd2', path: ['订单'], name: '退款查询', steps: [{ op: 'fetch' }] },
    { digest: 'd3', path: ['zzz'], name: 'other', steps: [] },
  ];
  const index = buildIndex(docs);
  assert.equal(index.count, 3);
  assert.equal(search(index, '退款 额度', { topK: 2 }).length, 2);
  const hits = search(index, '退款 额度');
  assert.equal(hits[0]!.doc.digest, 'd1');
  assert.ok(hits[0]!.score > hits[1]!.score);
  const pathOnly = buildIndex([{ digest: 'p', path: ['Alpha'], name: 'x', steps: [] }]);
  assert.ok(search(pathOnly, 'alpha')[0]!.score > PATH_PRIOR);
  const tie = buildIndex([
    { digest: 'b', path: ['x'], name: 'same', steps: [] },
    { digest: 'a', path: ['x'], name: 'same', steps: [] },
  ]);
  assert.deepEqual(search(tie, 'same').map((h) => h.id), ['a', 'b']);
  const noPath = buildIndex([{ digest: 'np', name: 'word', steps: [] }]);
  assert.equal(search(noPath, 'word').length, 1);
});

test('SkillWiki stores hierarchical nodes and retrieves deterministically', () => {
  const wiki = new SkillWiki();
  assert.throws(() => wiki.put(null as unknown as Parameters<SkillWiki['put']>[0]), TypeError);
  assert.throws(() => wiki.put({ name: 'x', steps: [], path: [] }), TypeError);
  assert.throws(() => wiki.put({ name: 'x', steps: [], path: [''] }), TypeError);
  assert.throws(() => wiki.put({ path: ['p'], steps: [] }), TypeError);
  assert.throws(() => wiki.put({ path: ['p'], name: 'n' } as unknown as Parameters<SkillWiki['put']>[0]), TypeError);

  const a = wiki.put({ path: ['退款', '额度'], name: '上限校验', steps: [{ op: 'fetch' }, { op: 'verify' }] });
  wiki.put({ path: ['订单'], name: '查询', steps: [{ op: 'fetch' }] });
  const dup = wiki.put({ path: ['退款', '额度'], name: '上限校验', steps: [{ op: 'fetch' }, { op: 'verify' }], version: 9 });
  assert.equal(dup, a);
  assert.equal(a.version, 1);
  assert.equal(Object.isFrozen(a), true);
  assert.deepEqual(a.aliases, []);
  assert.equal(wiki.put({ path: ['退款'], name: 'v', steps: [], aliases: ['x'], version: 2 }).version, 2);
  assert.equal(wiki.get('missing'), null);
  assert.equal(wiki.get(a.digest), a);
  assert.equal(wiki.list().length, 3);
  assert.equal(wiki.children(['退款']).length, 1);
  assert.equal(wiki.children([]).length, 2);

  const hits = wiki.retrieve('退款 额度', { topK: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.digest, a.digest);
  assert.equal(typeof hits[0]!.score, 'number');
  assert.deepEqual(wiki.retrieve('zzz-no-hit'), []);
});

test('AliasLedger promotes by CAS and refuses cycles', () => {
  const ledger = new AliasLedger();
  assert.throws(() => ledger.promote('', 'b', 0), TypeError);
  assert.equal(ledger.versionOf('a'), 0);
  assert.equal(codeOf(ledger.promote('a', 'a', 0)), 'E_SKILL_ALIAS_CYCLE');

  const stale = ledger.promote('a', 'b', 1) as unknown as { ok: boolean; code?: string; currentVersion?: number };
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'E_SKILL_ALIAS_STALE');
  assert.equal(stale.currentVersion, 0);

  const ok = ledger.promote('a', 'b', 0) as unknown as { ok: boolean; version?: number };
  assert.equal(ok.ok, true);
  assert.equal(ok.version, 1);
  assert.equal(ledger.versionOf('a'), 1);
  const chain = ledger.resolve('a');
  assert.deepEqual(chain, { ok: true, digest: 'b', chain: ['a', 'b'] });
  assert.deepEqual(ledger.resolve('b'), { ok: true, digest: 'b', chain: ['b'] });

  // two-hop closure and cycle refusal
  assert.equal(ledger.promote('b', 'c', 0).ok, true);
  assert.deepEqual(chainOf(ledger.resolve('a')), ['a', 'b', 'c']);
  const cycle = ledger.promote('c', 'a', 0) as unknown as { ok: boolean; code?: string; chain?: string[] };
  assert.equal(cycle.ok, false);
  assert.equal(cycle.code, 'E_SKILL_ALIAS_CYCLE');
  assert.deepEqual(cycle.chain, ['a', 'b', 'c', 'a']);

  // a pre-existing cycle is reported by resolve rather than looping forever
  ledger.edges.set('x', 'y');
  ledger.edges.set('y', 'x');
  const broken = ledger.resolve('x') as unknown as { ok: boolean; code?: string; chain?: string[] };
  assert.equal(broken.ok, false);
  assert.equal(broken.code, 'E_SKILL_ALIAS_CYCLE');
  assert.deepEqual(broken.chain, ['x', 'y', 'x']);
});


test('indexing and retrieval handle sparse documents and tie ordering', () => {
  assert.deepEqual(tokenize('!!!'), []);
  const sparse = buildIndex([
    { id: 'only-id' },
    { name: 'word' },
    {},
    { steps: [{}] },
  ]);
  assert.deepEqual(sparse.entries.map((e) => e.id), ['only-id', 'word', null, null]);
  assert.equal(search(sparse, '!!!').length, 0);

  const noPaths = buildIndex([{ id: 'b', name: 'word' }, { id: 'a', name: 'word' }]);
  assert.deepEqual(search(noPaths, 'word').map((h) => h.id), ['a', 'b']);
  assert.deepEqual(search(sparse, 'word').map((h) => h.id), ['word']);

  const wiki = new SkillWiki();
  const n1 = wiki.put({ path: ['p'], name: 'one', steps: [] });
  const n2 = wiki.put({ path: ['p'], name: 'two', steps: [] });
  assert.equal(wiki.list().length, 2);
  assert.deepEqual(wiki.list().map((n) => n.digest).sort(), [n1.digest, n2.digest].sort());
  assert.equal(wiki.retrieve('p').length, 2);
});
