import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSkillBody, validateFrontmatter, normalizeToGateVocabulary, classifyOp,
  routeCategoryOf, softRerank, createSkillDispatcher,
  SKILL_FRONTMATTER_ERRORS, E_SKILL_NO_STEPS, NORMALIZE_RULES,
} from '../../dist/skills/index.js';
import { SkillWiki } from '../../dist/skills/wiki.js';
import { evaluateGates } from '../../dist/skills/gates.js';

test('parseSkillBody extracts frontmatter, numbered steps, headings and line numbers', () => {
  assert.throws(() => parseSkillBody(null as never), TypeError);

  const plain = parseSkillBody('# Guide\nIntro\n1. Read the input\n2) Write the result\n## Notes\n- detail\n');
  assert.equal(plain.hasFrontmatter, false);
  assert.equal(plain.bodyStartLine, 0);
  assert.equal(plain.frontmatter.raw.name, undefined);
  assert.deepEqual(plain.numbered, [
    { text: 'Read the input', line: 3 },
    { text: 'Write the result', line: 4 },
  ]);
  assert.deepEqual(plain.headings.map((entry) => entry.text), ['Guide', 'Notes']);
  assert.equal(plain.steps, plain.numbered);

  const headed = parseSkillBody('# Title\n## Fetch data\n## Produce report\n');
  assert.equal(headed.numbered.length, 0);
  assert.deepEqual(headed.steps.map((entry) => entry.text), ['Title', 'Fetch data', 'Produce report']);
  assert.deepEqual(headed.steps.map((entry) => entry.line), [1, 2, 3]);

  const unclosed = parseSkillBody('---\nname: demo\ndescription: broken\n# body\n');
  assert.equal(unclosed.hasFrontmatter, false);
  assert.equal(unclosed.bodyStartLine, 0);
  assert.ok(unclosed.steps.some((step) => step.text === 'body'));

  const fenced = parseSkillBody('# Doc\n```bash\n1. not a step\n## not a heading\n```\n1. Real step\n');
  assert.deepEqual(fenced.steps.map((step) => step.text), ['Real step']);
  assert.equal(fenced.steps[0]!.line, 6);

  const fm = parseSkillBody([
    '---',
    'name: "refund-desk"',
    "description: 'Handles refunds'",
    'license: MIT',
    'compatibility: needs node',
    'allowed-tools: [Read, Write]',
    'metadata:',
    '  owner: ops',
    '  level: 2',
    '# a comment',
    'unknownKey: 42',
    'indented-without-key:',
    '  stray: value',
    '',
    'malformed line without colon',
    '---',
    '1. Read order',
    '2. Write refund',
  ].join('\n'));
  assert.equal(fm.hasFrontmatter, true);
  assert.equal(fm.bodyStartLine, 16);
  assert.equal(fm.frontmatter.name, 'refund-desk');
  assert.equal(fm.frontmatter.description, 'Handles refunds');
  assert.equal(fm.frontmatter.license, 'MIT');
  assert.equal(fm.frontmatter.compatibility, 'needs node');
  assert.deepEqual(fm.frontmatter.allowedTools, ['Read', 'Write']);
  assert.deepEqual(fm.frontmatter.metadata, { owner: 'ops', level: '2' });
  assert.deepEqual(fm.steps.map((step) => step.line), [17, 18]);

  const spacedTools = parseSkillBody('---\nname: x\ndescription: y\nallowed-tools: Read Write, Grep\nmetadata:\n  k: v\n---\n1. a\n');
  assert.deepEqual(spacedTools.frontmatter.allowedTools, ['Read', 'Write', 'Grep']);

  const malformed = parseSkillBody('---\nname: 7\ndescription: [a, b]\nallowed-tools:\n  - Read\n---\n1. step\n');
  assert.equal(malformed.frontmatter.name, '7');
  assert.equal(malformed.frontmatter.description, undefined);
  assert.equal(malformed.frontmatter.allowedTools, undefined);
  assert.equal(malformed.frontmatter.metadata, undefined);
  assert.equal(malformed.hasFrontmatter, true);
});

test('validateFrontmatter enforces the Agent Skills specification', () => {
  const valid = validateFrontmatter(
    { name: 'refund-desk', description: 'Handles refunds' },
    { directoryName: 'refund-desk' },
  );
  assert.deepEqual(valid, { ok: true, issues: [] });

  const missing = validateFrontmatter({}, {});
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.issues.map((issue) => issue.code), [
    SKILL_FRONTMATTER_ERRORS.NAME_REQUIRED,
    SKILL_FRONTMATTER_ERRORS.DESCRIPTION_REQUIRED,
  ]);

  const tooLongName = validateFrontmatter({
    raw: { name: 'A'.repeat(65), description: 'ok' },
  });
  assert.deepEqual(tooLongName.issues.map((issue) => issue.code), [
    SKILL_FRONTMATTER_ERRORS.NAME_TOO_LONG, SKILL_FRONTMATTER_ERRORS.NAME_FORMAT,
  ]);
  const tooLongValidName = validateFrontmatter({ name: 'a'.repeat(65), description: 'ok' });
  assert.deepEqual(tooLongValidName.issues.map((issue) => issue.code), [SKILL_FRONTMATTER_ERRORS.NAME_TOO_LONG]);

  for (const bad of ['Upper', 'has space', 'double--hyphen', '-leading', 'trailing-']) {
    const result = validateFrontmatter({ name: bad, description: 'ok' });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((issue) => issue.code === SKILL_FRONTMATTER_ERRORS.NAME_FORMAT), bad);
  }

  const mismatch = validateFrontmatter(
    { name: 'one', description: 'ok' },
    { directoryName: 'two' },
  );
  assert.deepEqual(mismatch.issues.map((issue) => issue.code), [SKILL_FRONTMATTER_ERRORS.NAME_DIRECTORY_MISMATCH]);

  const blankDescription = validateFrontmatter({ name: 'ok', description: '   ' });
  assert.deepEqual(blankDescription.issues.map((issue) => issue.code), [SKILL_FRONTMATTER_ERRORS.DESCRIPTION_REQUIRED]);

  const longDescription = validateFrontmatter({ name: 'ok', description: 'd'.repeat(1025) });
  assert.deepEqual(longDescription.issues.map((issue) => issue.code), [SKILL_FRONTMATTER_ERRORS.DESCRIPTION_TOO_LONG]);
});

test('classifyOp maps English and Chinese verbs with word boundaries', () => {
  assert.equal(classifyOp('builder tools'), null);
  assert.equal(classifyOp('already done'), null);
  assert.equal(classifyOp('Read the ticket')?.op, 'read');
  assert.equal(classifyOp('Reading files')?.op, 'read');
  assert.equal(classifyOp('Install dependencies first')?.op, 'install-deps');
  assert.equal(classifyOp('Run the tests')?.op, 'run');
  assert.equal(classifyOp('Validate output')?.op, 'verify');
  assert.equal(classifyOp('Convert to JSON')?.op, 'transform');
  assert.equal(classifyOp('读取订单并生成报告')?.op, 'read');
  assert.equal(classifyOp('写入文件')?.op, 'write');
  assert.equal(classifyOp('生成报告')?.op, 'write');
  assert.equal(classifyOp('发送通知')?.op, 'report');
  assert.equal(classifyOp('提交代码')?.op, 'commit');
  assert.equal(classifyOp('安装依赖')?.op, 'install-deps');
  assert.equal(classifyOp('执行测试')?.op, 'run');
  assert.equal(classifyOp('校验结果')?.op, 'verify');
  assert.equal(classifyOp('转换格式')?.op, 'transform');
  assert.equal(classifyOp('随便写点什么无关内容'), null);
});

test('normalizeToGateVocabulary orders, dedupes, partitions and synthesizes with evidence', () => {
  const full = normalizeToGateVocabulary([
    '# Refund workflow',
    '1. Read the ticket',
    '2. Fetch the customer order',
    '3. Install dependencies',
    '4. Run the test suite',
    '5. Generate the report',
    '6. Generate another report',
  ].join('\n'));
  assert.equal(full.ok, true);
  assert.equal(full.code, null);
  assert.equal(full.referenceOnly, false);
  assert.deepEqual(full.rules, NORMALIZE_RULES);
  assert.deepEqual(full.steps.map((step) => step.op), ['read', 'fetch', 'install-deps', 'run', 'write']);
  assert.deepEqual(full.steps.map((step) => step.origin), [
    'source:2', 'source:3', 'source:4', 'source:5', 'source:6',
  ]);
  const gate = evaluateGates({ steps: full.steps as never }, {
    registry: full.steps.map((step) => step.op),
    holdout: { withSkill: 1, without: 0 },
  });
  assert.equal(gate.ok, true);

  const synthesized = normalizeToGateVocabulary([
    '1. Process the data somehow',
    '- load the input file',
    '- confirm every row',
    '- write the final report',
  ].join('\n'));
  assert.equal(synthesized.ok, true);
  assert.deepEqual(synthesized.steps.map((step) => step.op), ['read', 'run', 'write']);
  assert.deepEqual(synthesized.steps.map((step) => step.origin), [
    'normalization:R-READ:load', 'source:1', 'normalization:R-PRODUCE:write',
  ]);
  assert.deepEqual(synthesized.evidence.map((entry) => entry.rule), ['R-READ', 'R-PRODUCE']);
  assert.equal(synthesized.evidence[0]!.line, 2);
  assert.equal(synthesized.evidence[0]!.token, 'load');
  assert.equal(synthesized.evidence[1]!.line, 4);

  const frontmatterOnlyEvidence = normalizeToGateVocabulary([
    '---',
    'name: demo',
    'description: read and write things',
    '---',
    '1. Do something',
  ].join('\n'));
  assert.equal(frontmatterOnlyEvidence.ok, true);
  assert.equal(frontmatterOnlyEvidence.referenceOnly, true);
  assert.deepEqual(frontmatterOnlyEvidence.steps.map((step) => step.op), ['run']);
  assert.deepEqual(frontmatterOnlyEvidence.evidence, []);

  const fenced = normalizeToGateVocabulary([
    '1. Do something',
    '```',
    '- read the secret',
    '- write the secret',
    '```',
  ].join('\n'));
  assert.equal(fenced.referenceOnly, true);
  assert.deepEqual(fenced.evidence, []);

  const chinese = normalizeToGateVocabulary('1. 执行操作\n2. 校验结果\n- 读取订单\n- 生成报告\n');
  assert.ok(chinese.steps.every((step) => typeof step.op === 'string'));
  const synthesizedZh = normalizeToGateVocabulary('1. 执行操作\n- 读取订单\n- 生成报告\n');
  assert.equal(synthesizedZh.steps[0]!.op, 'read');
  assert.equal(synthesizedZh.steps.at(-1)!.op, 'write');
  assert.equal(synthesizedZh.evidence[0]!.token, '读取');
  assert.equal(synthesizedZh.evidence[1]!.token, '生成');

  const longSnippet = normalizeToGateVocabulary(`1. Process things\n- read ${'x'.repeat(120)}\n`);
  assert.equal(longSnippet.evidence[0]!.snippet.endsWith('...'), true);
  assert.equal(longSnippet.evidence[0]!.snippet.length, 80);

  const comment = normalizeToGateVocabulary('1. Do something\n#hashtag\n- read the file\n');
  assert.equal(comment.steps[0]!.op, 'read');

  assert.throws(() => normalizeToGateVocabulary(123 as never), TypeError);
});

test('normalizeToGateVocabulary refuses documents without action steps', () => {
  for (const text of ['', 'Just a paragraph.', '---\nname: x\ndescription: y\n---\nno steps here']) {
    const result = normalizeToGateVocabulary(text);
    assert.equal(result.ok, false);
    assert.equal(result.code, E_SKILL_NO_STEPS);
    assert.deepEqual(result.steps, []);
    assert.equal(result.referenceOnly, true);
  }
});

test('routeCategoryOf and softRerank apply a bounded prior without dropping hits', () => {
  assert.equal(routeCategoryOf(['skills', 'github', 'payments', 'abc']), 'payments');
  assert.equal(routeCategoryOf(['退款', '额度']), '额度');
  assert.equal(routeCategoryOf(['solo']), 'solo');
  assert.equal(routeCategoryOf([]), 'uncategorized');
  assert.equal(routeCategoryOf(undefined), 'uncategorized');
  assert.equal(routeCategoryOf(['skills', 'github']), 'github');

  const hits = [
    { doc: { digest: 'b', path: ['skills', 'gh', 'shipping', 'b'], name: 'b' }, id: 'b', score: 10 },
    { doc: { digest: 'a', path: ['skills', 'gh', 'payments', 'a'], name: 'a' }, id: 'a', score: 9 },
  ];
  const flat = softRerank(hits, new Map());
  assert.deepEqual(flat.map((hit) => hit.doc.digest), ['b', 'a']);
  const boosted = softRerank(hits, new Map([['payments', 1]]), 0.25);
  assert.deepEqual(boosted.map((hit) => hit.doc.digest), ['a', 'b']);
  assert.equal(boosted[0]!.score, 9 * 1.25);
  assert.equal(boosted.length, 2);

  const tie = softRerank([
    { doc: { digest: 'z', path: ['p', 'z'] }, id: 'z', score: 1 },
    { doc: { digest: 'a', path: ['p', 'a'] }, id: 'a', score: 1 },
  ], new Map([['p', 0]]));
  assert.deepEqual(tie.map((hit) => hit.doc.digest), ['a', 'z']);

  const sparse = softRerank([
    { doc: {}, id: null, score: 1 },
    { doc: {}, id: 'x', score: 1 },
    { doc: {}, id: null, score: 1 },
  ], new Map());
  assert.equal(sparse.length, 3);
  assert.equal(sparse[0]!.score, 1);
});

test('createSkillDispatcher retrieves with flat recall then soft rerank and rebuilds on growth', () => {
  const wiki = new SkillWiki();
  const payments = wiki.put({
    path: ['skills', 'github', 'payments', 'refund-engine'],
    name: 'refund engine',
    description: 'refunds payments',
    steps: [{ op: 'fetch', description: 'refund' }],
  });
  const shipping = wiki.put({
    path: ['skills', 'github', 'shipping', 'refund-label'],
    name: 'refund label',
    description: 'refunds labels',
    steps: [{ op: 'fetch' }],
  });
  const dispatcher = createSkillDispatcher(wiki);
  assert.deepEqual(dispatcher.options, { candidateK: 50, lambda: 0.25, routeK: 10 });

  const retrieved = dispatcher.retrieve('refund payments', { topK: 2 });
  assert.equal(retrieved.length, 2);
  assert.equal(retrieved[0]!.digest, payments.digest);
  assert.ok(retrieved.some((hit) => hit.digest === shipping.digest));
  assert.ok(retrieved.every((hit) => hit.score > 0));

  const flat = dispatcher.flatRetrieve('refund payments', { topK: 2 });
  assert.equal(flat.length, 2);
  assert.ok(flat.some((hit) => hit.digest === shipping.digest));
  assert.equal(dispatcher.flatRetrieve('refund').length, 2);

  // A path-only match has candidates but no route signal: it degrades to the
  // flat ordering and is never dropped.
  const pathOnly = dispatcher.retrieve('github', { topK: 1 });
  assert.equal(pathOnly.length, 1);
  assert.ok(pathOnly[0]!.path.includes('github'));

  assert.deepEqual(dispatcher.retrieve('zzz-unmatched'), []);
  assert.deepEqual(dispatcher.retrieve('refund', { topK: 0 }), []);
  assert.deepEqual(dispatcher.flatRetrieve('refund', { topK: -1 }), []);

  const lambdaZero = createSkillDispatcher(wiki, { lambda: 0, candidateK: 1, routeK: 1 });
  assert.deepEqual(
    lambdaZero.retrieve('refund payments', { topK: 2 }).map((hit) => hit.digest),
    lambdaZero.flatRetrieve('refund payments', { topK: 2 }).map((hit) => hit.digest),
  );
  assert.equal(lambdaZero.retrieve('refund payments', { topK: 2 }).length, 2);
  assert.equal(lambdaZero.retrieve('refund payments', { topK: 1 }).length, 1);

  const added = wiki.put({
    path: ['skills', 'github', 'support', 'ticket-triage'],
    name: 'ticket triage',
    description: 'triage support tickets',
    steps: [{ op: 'run', description: 'triage' }],
  });
  const fresh = dispatcher.retrieve('ticket triage', { topK: 1 });
  assert.equal(fresh[0]!.digest, added.digest);
  assert.deepEqual(fresh[0]!.path, ['skills', 'github', 'support', 'ticket-triage']);

  assert.throws(() => createSkillDispatcher(wiki, { candidateK: 0 }), TypeError);
  assert.throws(() => createSkillDispatcher(wiki, { candidateK: 1.5 }), TypeError);
  assert.throws(() => createSkillDispatcher(wiki, { lambda: -1 }), TypeError);
  assert.throws(() => createSkillDispatcher(wiki, { lambda: Number.NaN }), TypeError);
  assert.throws(() => createSkillDispatcher(wiki, { routeK: 0 }), TypeError);
  assert.throws(() => createSkillDispatcher(wiki, { routeK: 1.5 }), TypeError);
});
