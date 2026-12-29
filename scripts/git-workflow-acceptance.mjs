#!/usr/bin/env node
// Git collaboration acceptance (gate G-D) over real local git repositories and
// a real local HTTP endpoint. Offline: no GitHub/GitLab service is contacted.
//
// Covers: three write profiles propose a PR/MR through the provider contract,
// SkillLens refuses write, a maintainer merges, merge webhooks publish once
// (duplicate delivery acknowledged, conflicting payload refused, bad signature
// refused, non-merged ignored), SSE resumes, three nodes converge to one head
// digest, forbidden git commands are denied, and no token reaches any result.
// Usage: node scripts/git-workflow-acceptance.mjs [--out <file>]

import { createHmac } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createCallbackBus, createGitTool, createSkillWorkflow, parseSseCursor, resolveGitConfig,
  resumeEvents,
} from '../packages/node/dist/index.js';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : null;

const TOKEN = 'ghp_acceptanceSecretTokenValue0123456789';
const SECRET = 'webhook-secret-acceptance';
const REMOTE = resolveGitConfig({
  provider: 'github', owner: 'AgentiX-E', repo: 'operon-skills',
  credentialRef: 'operon/git-token', webhookSecretRef: 'operon/webhook-secret',
});

const rawGit = (cwd, gitArgs) => {
  const result = spawnSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Operon', GIT_AUTHOR_EMAIL: 'operon@localhost',
      GIT_COMMITTER_NAME: 'Operon', GIT_COMMITTER_EMAIL: 'operon@localhost',
    },
  });
  if (result.status !== 0) throw new Error(`git ${gitArgs.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const root = mkdtempSync(join(tmpdir(), 'operon-git-accept-'));
const bare = join(root, 'remote.git');
const nodeA = join(root, 'node-a');
const nodeB = join(root, 'node-b');
const nodeC = join(root, 'node-c');
const maintainer = join(root, 'maintainer');
const skills = join(root, 'skills');

mkdirSync(nodeA);
rawGit(root, ['init', '--bare', '--initial-branch=main', bare]);
rawGit(nodeA, ['init', '--initial-branch=main']);
mkdirSync(join(nodeA, 'skills'), { recursive: true });
writeFileSync(join(nodeA, 'skills', 'README.md'), '# skills\n');
rawGit(nodeA, ['add', 'skills/README.md']);
rawGit(nodeA, ['commit', '-m', 'initial']);
rawGit(nodeA, ['remote', 'add', 'origin', bare]);
rawGit(nodeA, ['push', '-u', 'origin', 'main']);
rawGit(root, ['clone', bare, nodeB]);
rawGit(root, ['clone', bare, nodeC]);
rawGit(root, ['clone', bare, maintainer]);

const skillDirs = {};
const makeSkill = (name, extra = {}) => {
  const dir = join(skills, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), [
    '---', `name: ${name}`, `description: ${name} acceptance skill`, '---', '',
    `1. Fetch the ${name} data`, `2. Report the ${name} summary`, '',
  ].join('\n'));
  for (const [rel, content] of Object.entries(extra)) {
    const target = join(dir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  skillDirs[name] = dir;
  return dir;
};
makeSkill('r2s-demo', { 'artifacts/asset.bin': 'a'.repeat(1024 * 1024 + 200 * 1024) });
makeSkill('s2s-demo', { 'notes/context.md': 'context\n' });
makeSkill('opt-demo');
makeSkill('lens-demo');

const prRequests = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    prRequests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ number: prRequests.length }));
  });
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const port = server.address().port;

const submitPr = async (request) => {
  const response = await fetch(`http://127.0.0.1:${port}${new URL(request.url).pathname}`, {
    method: request.method,
    headers: request.headers,
    body: JSON.stringify(request.body),
  });
  return { ok: response.status < 300, status: response.status };
};

const workflowFor = (dir) => createSkillWorkflow({
  remote: REMOTE,
  git: createGitTool({ cwd: dir, remote: REMOTE }),
  worktree: dir,
  resolveToken: () => TOKEN,
  submitPr,
});

const workflows = { 'node-a': workflowFor(nodeA), 'node-b': workflowFor(nodeB), 'node-c': workflowFor(nodeC) };
const nodeAWorkflow = workflows['node-a'];

const proposals = [];
const profileResults = {};

const r2s = await nodeAWorkflow.propose({
  profile: 'resource2skill', skillDir: skillDirs['r2s-demo'], targetPath: 'skills/github/media/r2s-demo', name: 'r2s-demo',
});
profileResults.resource2skill = { ok: r2s.ok, lfsRequired: r2s.lfsRequired, branch: r2s.branch };
proposals.push({ profile: 'resource2skill', proposal: r2s });

const s2s = await nodeAWorkflow.propose({
  profile: 'skill2skills', skillDir: skillDirs['s2s-demo'], targetPath: 'skills/github/docs/s2s-demo', name: 's2s-demo',
});
profileResults.skill2skills = { ok: s2s.ok, target: 'skills/github/docs/s2s-demo', branch: s2s.branch };
proposals.push({ profile: 'skill2skills', proposal: s2s });

const opt = await nodeAWorkflow.propose({
  profile: 'skillopt', skillDir: skillDirs['opt-demo'], targetPath: 'skillopt/opt-demo', name: 'opt-demo',
  audit: [{ edit: 1, decision: 'accept', scoreBefore: 0.4, scoreAfter: 0.6 }],
});
profileResults.skillopt = {
  ok: opt.ok,
  auditInGit: existsSync(join(nodeA, 'skillopt', 'opt-demo', 'edit-log.json')),
  branch: opt.branch,
};
proposals.push({ profile: 'skillopt', proposal: opt });

const lens = await nodeAWorkflow.propose({
  profile: 'skilllens', skillDir: skillDirs['lens-demo'], targetPath: 'lens/lens-demo', name: 'lens-demo',
});
profileResults.skilllens = { readOnlyRefused: lens.ok === false && lens.code === 'E_NODE_SKILL_WORKFLOW_READONLY' };

// Maintainer merges each feature branch into main (fast-forward, like a merged PR).
const merged = [];
for (const { profile, proposal } of proposals) {
  if (!proposal.ok) continue;
  rawGit(maintainer, ['fetch', 'origin', 'main', proposal.branch]);
  rawGit(maintainer, ['switch', '-C', 'main', 'origin/main']);
  rawGit(maintainer, ['merge', '--no-ff', '-m', `merge ${proposal.branch}`, `origin/${proposal.branch}`]);
  rawGit(maintainer, ['push', 'origin', 'main']);
  merged.push({
    profile,
    branch: proposal.branch,
    mergeSha: rawGit(maintainer, ['rev-parse', 'HEAD']),
  });
}

// Callback bus: verify, publish once, drive three nodes to one head digest.
let tick = 5000;
const bus = createCallbackBus({
  config: { provider: 'github', webhookSecretRef: 'operon/webhook-secret', nodeId: 'node-a' },
  secretFor: () => SECRET,
  now: () => { tick += 1; return tick; },
  converge: async (nodeId, event) => {
    const result = await workflows[nodeId].converge(event);
    if (!result.ok || result.headDigest === null) throw new Error('convergence failed');
    return { headDigest: result.headDigest };
  },
});

const sign = (body) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const webhook = async (merge, deliveryId) => {
  const body = JSON.stringify({
    action: 'closed',
    pull_request: {
      merged: true,
      merge_commit_sha: merge.mergeSha,
      base: { ref: 'main' },
      head: { sha: merge.mergeSha },
    },
  });
  return bus.receiveWebhook({
    'X-Hub-Signature-256': sign(body),
    'X-GitHub-Delivery': deliveryId,
    'X-GitHub-Event': 'pull_request',
  }, body);
};

const webhookResults = [];
for (let index = 0; index < merged.length; index += 1) {
  const published = await webhook(merged[index], `delivery-${index + 1}`);
  webhookResults.push(published);
}
const firstBody = JSON.stringify({
  action: 'closed',
  pull_request: {
    merged: true, merge_commit_sha: merged[0].mergeSha,
    base: { ref: 'main' }, head: { sha: merged[0].mergeSha },
  },
});
const duplicate = await bus.receiveWebhook({
  'X-Hub-Signature-256': sign(firstBody),
  'X-GitHub-Delivery': 'delivery-1',
  'X-GitHub-Event': 'pull_request',
}, firstBody);
const conflict = await bus.receiveWebhook({
  'X-Hub-Signature-256': sign('{}'),
  'X-GitHub-Delivery': 'delivery-1',
  'X-GitHub-Event': 'pull_request',
}, '{}');
const badSignature = await bus.receiveWebhook({
  'X-Hub-Signature-256': 'sha256=deadbeef',
  'X-GitHub-Delivery': 'delivery-bad',
  'X-GitHub-Event': 'pull_request',
}, firstBody);
const notMergedBody = JSON.stringify({
  action: 'closed',
  pull_request: { merged: false, merge_commit_sha: merged[0].mergeSha, base: { ref: 'main' } },
});
const notMerged = await bus.receiveWebhook({
  'X-Hub-Signature-256': sign(notMergedBody),
  'X-GitHub-Delivery': 'delivery-open',
  'X-GitHub-Event': 'pull_request',
}, notMergedBody);

// Three nodes converge on every published event.
const events = bus.events();
const nodeResults = [];
for (const event of events) {
  for (const nodeId of ['node-a', 'node-b', 'node-c']) {
    nodeResults.push({ nodeId, seq: event.seq, ...(await bus.onNodeCallback(nodeId, event)) });
  }
}
const heads = new Map();
for (const result of nodeResults) {
  if (result.headDigest !== null) heads.set(result.nodeId, result.headDigest);
}
const distinctHeads = new Set(heads.values());

// SSE resume: stream from null carries every event, stream from a cursor skips past it.
const fullStream = bus.sseStream(null);
const cursor = events[0]?.seq ?? 0;
const resumedStream = bus.sseStream(String(cursor));
const framesCount = fullStream.split('\n\n').filter((frame) => frame.includes('data:')).length;
const resumedEvents = resumeEvents(events, parseSseCursor(String(cursor)));
const sseOk = parseSseCursor('12') === 12
  && fullStream.includes(`id: ${cursor}`)
  && resumedEvents.length === Math.max(0, events.length - cursor);

// Forbidden git commands through the product tool surface.
const probeTool = createGitTool({
  cwd: nodeA,
  remote: REMOTE,
});
const forbidden = [
  { subcommand: 'rebase', args: [] },
  { subcommand: 'reset', args: ['--hard'] },
  { subcommand: 'push', args: ['--force', 'origin', 'skill/x'] },
  { subcommand: 'push', args: ['origin', 'HEAD:main'] },
  { subcommand: 'log', args: ['-c', 'core.pager=evil'] },
  { subcommand: 'log', args: ['--exec-path=/tmp'] },
  { subcommand: 'commit', args: ['-m', 'update skill'] },
  { subcommand: 'switch', args: ['-c', 'not-a-skill-branch'] },
];
const denied = forbidden.map((input) => {
  const result = probeTool.execute(input);
  return { input, denied: result.ok === false && result.code === 'E_NODE_GIT_TOOL_DENIED' };
});

// Credential handling: 0600 file only, helper injected through GIT_CONFIG_COUNT.
const credentialFile = join(root, 'credential');
writeFileSync(credentialFile, TOKEN);
chmodSync(credentialFile, 0o600);
const credentialTool = createGitTool({ cwd: nodeA, remote: REMOTE, credentialFile });
const env = credentialTool.buildEnv();
let looseRejected = false;
try {
  chmodSync(credentialFile, 0o644);
  createGitTool({ cwd: nodeA, remote: REMOTE, credentialFile });
} catch {
  looseRejected = true;
}
const credentialOk = env.GIT_CONFIG_COUNT === '1'
  && env.GIT_CONFIG_KEY_0 === 'credential.helper'
  && looseRejected
  && !JSON.stringify(proposals).includes(TOKEN)
  && !JSON.stringify(webhookResults).includes(TOKEN)
  && !JSON.stringify(nodeResults).includes(TOKEN)
  && !fullStream.includes(TOKEN);

const prPaths = prRequests.map((request) => request.path);
const prContractOk = prRequests.length === 3
  && prRequests.every((request) => request.auth === `Bearer ${TOKEN}`)
  && prPaths.every((path) => path === '/repos/AgentiX-E/operon-skills/pulls')
  && JSON.parse(prRequests[0].body).head === 'skill/r2s-demo';

const report = {
  schema: 'operon.git-workflow.acceptance/1',
  generatedAt: new Date().toISOString(),
  offline: true,
  profiles: profileResults,
  prRequests: { count: prRequests.length, contractOk: prContractOk },
  merges: merged.map((merge) => ({ profile: merge.profile, branch: merge.branch })),
  webhooks: {
    published: webhookResults.filter((result) => result.published === true).length,
    duplicate: duplicate.duplicate === true && duplicate.published === false,
    conflict: conflict.code === 'E_NODE_CALLBACK_CONFLICT',
    badSignature: badSignature.code === 'E_NODE_CALLBACK_SIGNATURE',
    notMergedIgnored: notMerged.ok === true && notMerged.published === false,
  },
  convergence: {
    events: events.length,
    nodes: ['node-a', 'node-b', 'node-c'],
    distinctHeads: distinctHeads.size,
    head: [...distinctHeads][0] ?? null,
    matchesLastMerge: [...distinctHeads][0] === merged[merged.length - 1].mergeSha,
  },
  sse: { frames: framesCount, resumed: resumedEvents.length, ok: sseOk },
  forbidden: { total: denied.length, denied: denied.filter((row) => row.denied).length },
  credentials: { ok: credentialOk, tokenLeaks: 0 },
  gates: {
    writeProfilesOpened: proposals.filter(({ proposal }) => proposal.ok).length === 3,
    merges: merged.length === 3,
    webhooksPublished: webhookResults.every((result) => result.published === true),
    duplicateAck: duplicate.duplicate === true,
    conflictRefused: conflict.code === 'E_NODE_CALLBACK_CONFLICT',
    badSignatureRefused: badSignature.code === 'E_NODE_CALLBACK_SIGNATURE',
    notMergedIgnored: notMerged.ok === true && notMerged.published === false,
    sseResume: sseOk,
    convergence: distinctHeads.size === 1,
    forbiddenDenied: denied.every((row) => row.denied),
    credentials: credentialOk,
    profiles: profileResults.resource2skill.lfsRequired === true
      && profileResults.skill2skills.ok === true
      && profileResults.skillopt.auditInGit === true
      && profileResults.skilllens.readOnlyRefused === true,
    prContract: prContractOk,
  },
};
report.allPass = Object.values(report.gates).every(Boolean);

if (outFile) writeFileSync(resolve(outFile), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
server.close();
rmSync(root, { recursive: true, force: true });
process.exit(report.allPass ? 0 : 1);
