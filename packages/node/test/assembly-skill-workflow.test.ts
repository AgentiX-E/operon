import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createGitTool, createSkillWorkflow, NODE_ERRORS, resolveGitConfig, SKILL_WORKFLOW_PROFILES,
  SKILL_WORKFLOW_PROFILE_SPECS,
} from '../dist/index.js';
import type { GitRemoteConfig, PrRequest, PrSubmitResult, SkillMergeEvent } from '../dist/index.js';

const temp = (): string => mkdtempSync(join(tmpdir(), 'operon-skill-workflow-'));

const rawGit = (cwd: string, args: string[]): string => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e',
      GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e',
    },
  });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
};

const baseRemote = (over: Partial<Parameters<typeof resolveGitConfig>[0]> = {}): GitRemoteConfig =>
  resolveGitConfig({
    provider: 'github', owner: 'AgentiX-E', repo: 'operon-skills',
    credentialRef: 'operon/git-token', webhookSecretRef: 'operon/webhook-secret', ...over,
  });

const makeRepo = (root: string): { bare: string; work: string } => {
  const bare = join(root, 'remote.git');
  const work = join(root, 'work');
  mkdirSync(work);
  rawGit(root, ['init', '--bare', '--initial-branch=main', bare]);
  rawGit(work, ['init', '--initial-branch=main']);
  writeFileSync(join(work, 'README.md'), '# skills\n');
  rawGit(work, ['add', 'README.md']);
  rawGit(work, ['commit', '-m', 'initial']);
  rawGit(work, ['remote', 'add', 'origin', bare]);
  rawGit(work, ['push', '-u', 'origin', 'main']);
  return { bare, work };
};

const skillDirOf = (root: string, name = 'demo-skill', extra: Record<string, string> = {}): string => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), [
    '---', `name: ${name}`, 'description: Demo skill', '---', '',
    '1. Fetch the data', '2. Report the result', '',
  ].join('\n'));
  for (const [rel, content] of Object.entries(extra)) {
    const target = join(dir, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return dir;
};

const fakeGit = (root: string, failSub: string): string => {
  const bin = join(root, `fake-${failSub}`);
  mkdirSync(bin, { recursive: true });
  const script = join(bin, 'git');
  writeFileSync(script, [
    '#!/bin/sh',
    `if [ "$1" = "${failSub}" ]; then`,
    `  echo "boom from ${failSub}" >&2`,
    '  exit 1',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(script, 0o755);
  return bin;
};

test('workflow profiles are declared with distinct write postures', () => {
  assert.deepEqual(SKILL_WORKFLOW_PROFILES, ['resource2skill', 'skill2skills', 'skillopt', 'skilllens']);
  assert.equal(SKILL_WORKFLOW_PROFILE_SPECS.skilllens.readOnly, true);
  assert.equal(SKILL_WORKFLOW_PROFILE_SPECS.skillopt.auditFile, 'edit-log.json');
  assert.equal(SKILL_WORKFLOW_PROFILE_SPECS.skill2skills.readOnly, false);
  assert.equal(SKILL_WORKFLOW_PROFILE_SPECS.resource2skill.auditFile, null);
});

test('workflow proposes a skill PR over a real offline repository without leaking the token', async () => {
  const root = temp();
  try {
    const { work } = makeRepo(root);
    const skillDir = skillDirOf(root, 'demo-skill', { 'notes/usage.md': 'use it\n' });
    const git = createGitTool({ cwd: work, remote: baseRemote() });
    const requests: PrRequest[] = [];
    const workflow = createSkillWorkflow({
      remote: baseRemote(),
      git,
      worktree: work,
      resolveToken: () => 'tok-secret-value',
      submitPr: (request): PrSubmitResult => {
        requests.push(request);
        return { ok: true, status: 201 };
      },
    });

    const proposal = await workflow.propose({
      profile: 'skill2skills',
      skillDir,
      targetPath: 'skills/github/docs/demo-skill',
      name: 'demo-skill',
      title: 'skill: demo-skill',
    });
    assert.equal(proposal.ok, true, String(proposal.detail));
    assert.equal(proposal.profile, 'skill2skills');
    assert.equal(proposal.branch, 'skill/demo-skill');
    assert.match(proposal.commitMessage!, /^skill:demo-skill:[0-9a-f]{12}$/);
    assert.match(proposal.headDigest!, /^[0-9a-f]{40}$/);
    assert.equal(proposal.prStatus, 201);
    assert.equal(proposal.lfsRequired, false);
    assert.equal(proposal.pr!.url, 'https://api.github.com/repos/AgentiX-E/operon-skills/pulls');
    assert.equal(proposal.pr!.method, 'POST');
    assert.equal(proposal.pr!.body.head, 'skill/demo-skill');
    assert.equal(proposal.pr!.body.base, 'main');
    assert.deepEqual(proposal.steps.map((step) => step.step), ['package', 'branch', 'commit', 'push', 'pr']);
    assert.equal(JSON.stringify(proposal).includes('tok-secret-value'), false);
    assert.equal(JSON.stringify(proposal).includes('Authorization'), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.headers.Authorization, 'Bearer tok-secret-value');

    assert.equal(existsSync(join(work, 'skills/github/docs/demo-skill/SKILL.md')), true);
    assert.equal(readFileSync(join(work, 'skills/github/docs/demo-skill/notes/usage.md'), 'utf8'), 'use it\n');
    const log = rawGit(work, ['log', '--oneline', '--all']);
    assert.match(log, /skill:demo-skill:[0-9a-f]{12}/);

    // Re-proposing on the existing skill branch reuses that branch.
    writeFileSync(join(skillDir, 'notes/usage.md'), 'use it twice\n');
    const second = await workflow.propose({
      profile: 'skill2skills', skillDir, targetPath: 'skills/github/docs/demo-skill', name: 'demo-skill',
    });
    assert.equal(second.ok, true, String(second.detail));
    assert.match(second.steps.find((step) => step.step === 'branch')!.detail!, /^reused /);
    assert.notEqual(second.commitMessage, proposal.commitMessage);

    // SkillOpt carries its edit log; Resource2Skill flags oversized artifacts for LFS.
    const opt = await workflow.propose({
      profile: 'skillopt', skillDir, targetPath: 'skillopt/demo-skill', name: 'demo-skill-opt',
      audit: [{ step: 1, decision: 'accept', score: 0.5 }],
    });
    assert.equal(opt.ok, true, String(opt.detail));
    assert.equal(opt.branch, 'skill/demo-skill-opt');
    assert.equal(
      readFileSync(join(work, 'skillopt/demo-skill/edit-log.json'), 'utf8').includes('"decision": "accept"'),
      true,
    );
    const large = skillDirOf(root, 'large-skill', { 'artifacts/big.bin': 'a'.repeat(1048577) });
    const r2s = await workflow.propose({
      profile: 'resource2skill', skillDir: large, targetPath: 'skills/github/media/large-skill', name: 'large-skill',
    });
    assert.equal(r2s.ok, true, String(r2s.detail));
    assert.equal(r2s.lfsRequired, true);

    // GitLab uses the provider-specific request path and header.
    const gitlabRequests: PrRequest[] = [];
    const gitlab = createSkillWorkflow({
      remote: baseRemote({ provider: 'gitlab' }),
      git,
      worktree: work,
      resolveToken: () => 'gl-token',
      submitPr: (request) => {
        gitlabRequests.push(request);
        return { ok: true, status: 200 };
      },
    });
    const merge = await gitlab.propose({
      profile: 'skill2skills', skillDir, targetPath: 'skills/gitlab/docs/demo', name: 'demo-skill-gitlab',
    });
    assert.equal(merge.ok, true, String(merge.detail));
    assert.equal(
      gitlabRequests[0]!.url,
      'https://gitlab.com/api/v4/projects/AgentiX-E%2Foperon-skills/merge_requests',
    );
    assert.equal(gitlabRequests[0]!.headers['PRIVATE-TOKEN'], 'gl-token');
    assert.equal(merge.pr!.body.source_branch, 'skill/demo-skill-gitlab');

    // Convergence fetches the main branch and reports the fetched head.
    const converged = await workflow.converge({ seq: 1 } as SkillMergeEvent);
    assert.equal(converged.ok, true, String(converged.detail));
    assert.equal(converged.headDigest, rawGit(work, ['rev-parse', 'origin/main']));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workflow refuses invalid input, read-only profiles and missing audit logs', async () => {
  const root = temp();
  try {
    const { work } = makeRepo(root);
    const skillDir = skillDirOf(root);
    const git = createGitTool({ cwd: work, remote: baseRemote() });
    assert.throws(
      () => createSkillWorkflow(null as never),
      (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.SKILL_WORKFLOW_INPUT,
    );
    assert.throws(
      () => createSkillWorkflow({ remote: baseRemote(), git, worktree: '', resolveToken: () => 'x', submitPr: () => ({ ok: true, status: 200 }) }),
      (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.SKILL_WORKFLOW_INPUT,
    );
    assert.throws(
      () => createSkillWorkflow({ remote: baseRemote(), git, worktree: work, resolveToken: null as never, submitPr: () => ({ ok: true, status: 200 }) }),
      (error: unknown) => (error as { code?: string }).code === NODE_ERRORS.SKILL_WORKFLOW_INPUT,
    );

    const workflow = createSkillWorkflow({
      remote: baseRemote(), git, worktree: work,
      resolveToken: () => 'tok',
      submitPr: () => ({ ok: true, status: 200 }),
    });
    const refuse = (input: unknown) => workflow.propose(input as never);

    for (const input of [
      null,
      { profile: 'nope', skillDir, targetPath: 'skills/x', name: 'demo' },
      { profile: 'skill2skills', skillDir, targetPath: '../escape', name: 'demo' },
      { profile: 'skill2skills', skillDir, targetPath: '/abs', name: 'demo' },
      { profile: 'skill2skills', skillDir, targetPath: 'skills\\x', name: 'demo' },
      { profile: 'skill2skills', skillDir, targetPath: 'skills/x', name: 'Demo_Skill' },
      { profile: 'skill2skills', skillDir: '', targetPath: 'skills/x', name: 'demo' },
    ]) {
      const result = await refuse(input);
      assert.equal(result.ok, false);
      assert.equal(result.code, NODE_ERRORS.SKILL_WORKFLOW_INPUT);
    }

    const lens = await workflow.propose({
      profile: 'skilllens', skillDir, targetPath: 'skills/x', name: 'demo-skill',
    });
    assert.equal(lens.code, NODE_ERRORS.SKILL_WORKFLOW_READONLY);
    assert.equal(lens.branch, 'skill/demo-skill');

    const noAudit = await workflow.propose({
      profile: 'skillopt', skillDir, targetPath: 'skills/x', name: 'demo-skill',
    });
    assert.equal(noAudit.code, NODE_ERRORS.SKILL_WORKFLOW_AUDIT);
    const emptyAudit = await workflow.propose({
      profile: 'skillopt', skillDir, targetPath: 'skills/x', name: 'demo-skill', audit: [],
    });
    assert.equal(emptyAudit.code, NODE_ERRORS.SKILL_WORKFLOW_AUDIT);

    const missingDir = await workflow.propose({
      profile: 'skill2skills', skillDir: join(root, 'missing-skill'), targetPath: 'skills/x', name: 'demo-skill',
    });
    assert.equal(missingDir.code, NODE_ERRORS.SKILL_WORKFLOW_INPUT);
    assert.match(missingDir.detail!, /unreadable skill directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workflow maps git failures, token failures and PR rejection to named refusals', async () => {
  const root = temp();
  try {
    const { work } = makeRepo(root);
    const skillDir = skillDirOf(root);
    const runWith = async (
      failSub: string,
      overrides: {
        resolveToken?: () => string | Promise<string>;
        submitPr?: (request: PrRequest) => PrSubmitResult;
      } = {},
    ) => {
      const fakeWork = join(root, `work-${failSub}-${Math.random().toString(16).slice(2)}`);
      mkdirSync(fakeWork);
      const git = createGitTool({
        cwd: fakeWork,
        remote: baseRemote(),
        env: { PATH: fakeGit(root, failSub) },
      });
      const workflow = createSkillWorkflow({
        remote: baseRemote(),
        git,
        worktree: fakeWork,
        resolveToken: overrides.resolveToken ?? (() => 'tok'),
        submitPr: overrides.submitPr ?? (() => ({ ok: true, status: 200 })),
      });
      return workflow.propose({
        profile: 'skill2skills', skillDir, targetPath: 'skills/x', name: 'demo-skill',
      });
    };

    const switchFail = await runWith('switch');
    assert.equal(switchFail.code, NODE_ERRORS.GIT_TOOL_DENIED);
    assert.match(switchFail.detail!, /cannot switch/);

    const addFail = await runWith('add');
    assert.equal(addFail.code, NODE_ERRORS.GIT_TOOL_DENIED);
    assert.match(addFail.detail!, /add failed/);

    const commitFail = await runWith('commit');
    assert.match(commitFail.detail!, /commit failed/);
    assert.match(commitFail.commitMessage!, /^skill:demo-skill:/);

    const pushFail = await runWith('push');
    assert.match(pushFail.detail!, /push failed/);

    const noHead = await runWith('rev-parse');
    assert.equal(noHead.ok, true);
    assert.equal(noHead.headDigest, null);

    const tokenFail = await runWith('none', {
      resolveToken: () => {
        throw new Error('secret store offline');
      },
    });
    assert.equal(tokenFail.code, NODE_ERRORS.SKILL_WORKFLOW_PR);
    assert.match(tokenFail.detail!, /token resolution failed/);

    const emptyToken = await runWith('none', { resolveToken: () => '' });
    assert.equal(emptyToken.code, NODE_ERRORS.SKILL_WORKFLOW_PR);
    assert.match(emptyToken.detail!, /could not be built/);

    const rejected = await runWith('none', { submitPr: () => ({ ok: false, status: 422, message: 'unprocessable' }) });
    assert.equal(rejected.code, NODE_ERRORS.SKILL_WORKFLOW_PR);
    assert.equal(rejected.prStatus, 422);
    assert.match(rejected.detail!, /status 422/);

    const git = createGitTool({ cwd: work, remote: baseRemote() });
    const workflow = createSkillWorkflow({
      remote: baseRemote(), git, worktree: work,
      resolveToken: () => 'tok', submitPr: () => ({ ok: true, status: 200 }),
    });
    assert.equal((await workflow.converge({ seq: 0 } as SkillMergeEvent)).code, NODE_ERRORS.CALLBACK_INVALID);
    assert.equal((await workflow.converge(null as never)).code, NODE_ERRORS.CALLBACK_INVALID);

    const fetchFail = createSkillWorkflow({
      remote: baseRemote(),
      git: createGitTool({ cwd: work, remote: baseRemote(), env: { PATH: fakeGit(root, 'fetch') } }),
      worktree: work, resolveToken: () => 'tok', submitPr: () => ({ ok: true, status: 200 }),
    });
    const fetchRefused = await fetchFail.converge({ seq: 1 } as SkillMergeEvent);
    assert.equal(fetchRefused.ok, false);
    assert.match(fetchRefused.detail!, /fetch failed/);

    const revParseFail = createSkillWorkflow({
      remote: baseRemote(),
      git: createGitTool({ cwd: work, remote: baseRemote(), env: { PATH: fakeGit(root, 'rev-parse') } }),
      worktree: work, resolveToken: () => 'tok', submitPr: () => ({ ok: true, status: 200 }),
    });
    const headRefused = await revParseFail.converge({ seq: 1 } as SkillMergeEvent);
    assert.equal(headRefused.ok, false);
    assert.match(headRefused.detail!, /rev-parse failed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
