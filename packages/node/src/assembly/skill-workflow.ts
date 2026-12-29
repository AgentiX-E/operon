// Skill PR projection: one shared collaboration trunk for the four skill
// workflows (Resource2Skill, Skill2Skills, SkillOpt, SkillLens).
//
// A proposal is always: feature branch under the configured prefix -> package
// files committed with `skill:<name>:<12hex>` -> push -> provider PR/MR. The
// merge callback and convergence keep the same trunk: a node fetches the main
// branch and reports the fetched head digest back to the callback bus.
//
// Profiles differ only in write posture and audit requirements, never in
// protocol: SkillLens is read-only, SkillOpt carries its edit log with the
// package, Resource2Skill flags artifacts above the LFS threshold, and
// Skill2Skills writes the canonical `skills/<platform>/<category>/<id>` tree.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { buildPrRequest } from './git-config.js';
import type { GitRemoteConfig, PrRequest } from './git-config.js';
import { listSkillFiles } from './skill-import.js';
import type { GitTool } from './git-tool.js';
import type { SkillMergeEvent } from './callback-bus.js';

export const SKILL_WORKFLOW_PROFILES = Object.freeze([
  'resource2skill', 'skill2skills', 'skillopt', 'skilllens',
] as const);

export type SkillWorkflowProfile = (typeof SKILL_WORKFLOW_PROFILES)[number];

export interface SkillWorkflowProfileSpec {
  readonly id: SkillWorkflowProfile;
  readonly readOnly: boolean;
  readonly auditFile: string | null;
  readonly description: string;
}

export const SKILL_WORKFLOW_PROFILE_SPECS: Readonly<Record<SkillWorkflowProfile, SkillWorkflowProfileSpec>> = Object.freeze({
  resource2skill: Object.freeze({
    id: 'resource2skill',
    readOnly: false,
    auditFile: null,
    description: 'Resource-derived skill: package files commit to the repository; large artifacts are flagged for LFS.',
  }),
  skill2skills: Object.freeze({
    id: 'skill2skills',
    readOnly: false,
    auditFile: null,
    description: 'Canonical skills/<platform>/<category>/<id> tree with content-addressed namespaces.',
  }),
  skillopt: Object.freeze({
    id: 'skillopt',
    readOnly: false,
    auditFile: 'edit-log.json',
    description: 'Optimized skill: the edit log travels with the package so every edit is reconstructable from Git.',
  }),
  skilllens: Object.freeze({
    id: 'skilllens',
    readOnly: true,
    auditFile: null,
    description: 'Read-only observational analysis: never writes the skill tree or opens a PR.',
  }),
});

/** Artifacts above this many bytes are flagged as needing a large-file store. */
export const LFS_ARTIFACT_BYTES = 1048576;

const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;

export interface PrSubmitResult {
  readonly ok: boolean;
  readonly status: number;
  readonly message?: string | null;
}

export interface SkillWorkflowOptions {
  readonly remote: GitRemoteConfig;
  readonly git: GitTool;
  /** Repository worktree the git tool operates on. */
  readonly worktree: string;
  /** Resolve the repository token at call time; never stored or returned. */
  readonly resolveToken: () => string | Promise<string>;
  /** Transport boundary: sends the fully built PR/MR request. */
  readonly submitPr: (request: PrRequest) => Promise<PrSubmitResult> | PrSubmitResult;
}

export interface ProposeInput {
  readonly profile: SkillWorkflowProfile;
  readonly skillDir: string;
  /** Repository-relative target directory, POSIX segments only. */
  readonly targetPath: string;
  readonly name: string;
  readonly title?: string;
  readonly body?: string;
  readonly audit?: readonly unknown[];
}

export interface SkillWorkflowStep {
  readonly step: string;
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface SkillPrProposal {
  readonly ok: boolean;
  readonly code: string | null;
  readonly detail: string | null;
  readonly profile: SkillWorkflowProfile;
  readonly branch: string;
  readonly commitMessage: string | null;
  readonly headDigest: string | null;
  readonly pr: {
    readonly url: string;
    readonly method: string;
    readonly body: Readonly<Record<string, unknown>>;
  } | null;
  readonly prStatus: number | null;
  readonly manifestDigest: string | null;
  readonly lfsRequired: boolean;
  readonly steps: readonly SkillWorkflowStep[];
}

export interface ConvergenceResult {
  readonly ok: boolean;
  readonly headDigest: string | null;
  readonly code: string | null;
  readonly detail: string | null;
}

export interface SkillWorkflow {
  readonly profiles: readonly SkillWorkflowProfile[];
  readonly specs: Readonly<Record<SkillWorkflowProfile, SkillWorkflowProfileSpec>>;
  propose(input: ProposeInput): Promise<SkillPrProposal>;
  converge(event: SkillMergeEvent): Promise<ConvergenceResult>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function safeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.includes('\\')) return false;
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/**
 * Create the workflow trunk. Options are validated eagerly: an unknown git
 * layout or missing transport is a construction error, not a runtime refusal.
 */
export function createSkillWorkflow(options: SkillWorkflowOptions): SkillWorkflow {
  if (!isObject(options) || !isObject(options.remote) || !isObject(options.git)) {
    throw new NodeError(NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'createSkillWorkflow needs remote and git options');
  }
  if (typeof options.worktree !== 'string' || options.worktree.length === 0) {
    throw new NodeError(NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'createSkillWorkflow requires a worktree path');
  }
  if (typeof options.resolveToken !== 'function' || typeof options.submitPr !== 'function') {
    throw new NodeError(NODE_ERRORS.SKILL_WORKFLOW_INPUT,
      'createSkillWorkflow requires resolveToken and submitPr functions');
  }
  const remote = options.remote;
  const git = options.git;
  const worktree = options.worktree;
  const resolveToken = options.resolveToken;
  const submitPr = options.submitPr;

  const propose = async (input: ProposeInput): Promise<SkillPrProposal> => {
    const steps: SkillWorkflowStep[] = [];
    const push = (step: string, ok: boolean, code: string | null, detail: string | null): void => {
      steps.push(Object.freeze({ step, ok, code, detail }));
    };
    const stop = (
      profile: SkillWorkflowProfile, branch: string, code: string, detail: string,
      extras: Partial<SkillPrProposal> = {},
    ): SkillPrProposal => Object.freeze({
      ok: false,
      code,
      detail,
      profile,
      branch,
      commitMessage: null,
      headDigest: null,
      pr: null,
      prStatus: null,
      manifestDigest: null,
      lfsRequired: false,
      ...extras,
      steps: Object.freeze([...steps]),
    });

    if (!isObject(input)) {
      return stop('skill2skills', '', NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'propose input must be an object');
    }
    const profile = input.profile;
    if (typeof profile !== 'string' || !(SKILL_WORKFLOW_PROFILES as readonly string[]).includes(profile)) {
      return stop('skill2skills', '', NODE_ERRORS.SKILL_WORKFLOW_INPUT, `unknown workflow profile ${String(profile)}`);
    }
    const typed = profile as SkillWorkflowProfile;
    if (!safeRelativePath(input.targetPath)) {
      return stop(typed, '', NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'targetPath must be a repository-relative POSIX path');
    }
    if (typeof input.name !== 'string' || !SKILL_NAME.test(input.name)) {
      return stop(typed, '', NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'name must be lowercase alphanumerics with hyphens');
    }
    if (typeof input.skillDir !== 'string' || input.skillDir.length === 0) {
      return stop(typed, '', NODE_ERRORS.SKILL_WORKFLOW_INPUT, 'skillDir must be a non-empty path');
    }
    const spec = SKILL_WORKFLOW_PROFILE_SPECS[typed];
    const branch = `${remote.featurePrefix}${input.name}`;
    if (spec.readOnly) {
      return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_READONLY,
        `profile ${typed} is read-only and never opens a PR`);
    }

    // The audit log is part of the SkillOpt package, not a side channel.
    let auditText: string | null = null;
    if (spec.auditFile !== null) {
      if (!Array.isArray(input.audit) || input.audit.length === 0) {
        return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_AUDIT,
          `profile ${typed} requires a non-empty edit audit log`);
      }
      auditText = JSON.stringify(input.audit, null, 2);
    }

    // Package files: manifest digest over the source directory, byte copy into the worktree.
    let sourceFiles: string[];
    try {
      sourceFiles = listSkillFiles(input.skillDir);
    } catch (error) {
      return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_INPUT,
        `unreadable skill directory: ${(error as Error).message}`);
    }
    const manifestParts: string[] = [];
    const targetDir = join(worktree, ...input.targetPath.split('/'));
    let totalBytes = 0;
    let lfsRequired = false;
    for (const file of sourceFiles) {
      const rel = relative(input.skillDir, file).split('\\').join('/');
      const content = readFileSync(file);
      manifestParts.push(`${rel}:${createHash('sha256').update(content).digest('hex')}:${content.length}`);
      const target = join(targetDir, ...rel.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      totalBytes += content.length;
      if (content.length > LFS_ARTIFACT_BYTES) lfsRequired = true;
    }
    const manifestDigest = sha256Hex(manifestParts.join('\n'));
    if (auditText !== null) {
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(join(targetDir, spec.auditFile as string), auditText);
    }
    push('package', true, null, `${sourceFiles.length} files, ${totalBytes} bytes`);

    // Branch: create from the fetched main tip, otherwise reuse an existing branch.
    // A best-effort fetch refreshes `origin/<main>` so a new branch never bases
    // on a previous skill branch that happened to be checked out.
    git.execute({ subcommand: 'fetch', args: ['origin', remote.mainBranch] });
    const created = git.execute({
      subcommand: 'switch', args: ['-c', branch, `origin/${remote.mainBranch}`],
    });
    if (created.ok) {
      push('branch', true, null, `created ${branch} from origin/${remote.mainBranch}`);
    } else {
      const existing = git.execute({ subcommand: 'switch', args: [branch] });
      if (!existing.ok) {
        return stop(typed, branch, existing.code as string,
          `cannot switch to ${branch}: ${existing.stderr}`, { manifestDigest, lfsRequired });
      }
      push('branch', true, null, `reused ${branch}`);
    }

    const added = git.execute({ subcommand: 'add', args: ['--', input.targetPath] });
    if (!added.ok) {
      return stop(typed, branch, added.code as string,
        `add failed: ${added.stderr}`, { manifestDigest, lfsRequired });
    }
    const commitMessage = `skill:${input.name}:${sha256Hex(manifestDigest).slice(0, 12)}`;
    const committed = git.execute({ subcommand: 'commit', args: ['-m', commitMessage] });
    if (!committed.ok) {
      return stop(typed, branch, committed.code as string,
        `commit failed: ${committed.stderr}`, { manifestDigest, lfsRequired, commitMessage });
    }
    push('commit', true, null, commitMessage);

    const pushed = git.execute({ subcommand: 'push', args: ['origin', branch] });
    if (!pushed.ok) {
      return stop(typed, branch, pushed.code as string,
        `push failed: ${pushed.stderr}`, { manifestDigest, lfsRequired, commitMessage });
    }
    push('push', true, null, `pushed ${branch}`);

    const head = git.execute({ subcommand: 'rev-parse', args: ['HEAD'] });
    const headDigest = head.ok ? head.stdout.trim() : null;

    // PR/MR: the token lives only inside the request handed to the transport.
    let token: string;
    try {
      token = await resolveToken();
    } catch {
      return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_PR,
        'token resolution failed; nothing was submitted', { manifestDigest, lfsRequired, commitMessage, headDigest });
    }
    let request: PrRequest;
    try {
      request = buildPrRequest(remote, token, {
        title: input.title ?? `skill: ${input.name}`,
        head: branch,
        body: input.body ?? `Workflow: ${typed}\nManifest: ${manifestDigest}\nFiles: ${sourceFiles.length}`,
      });
    } catch {
      return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_PR,
        'provider request could not be built', { manifestDigest, lfsRequired, commitMessage, headDigest });
    }
    const submitted = await submitPr(request);
    if (!submitted.ok) {
      return stop(typed, branch, NODE_ERRORS.SKILL_WORKFLOW_PR,
        `provider rejected the request with status ${submitted.status}`,
        { manifestDigest, lfsRequired, commitMessage, headDigest, prStatus: submitted.status });
    }
    push('pr', true, null, `status ${submitted.status}`);
    return Object.freeze({
      ok: true,
      code: null,
      detail: null,
      profile: typed,
      branch,
      commitMessage,
      headDigest,
      pr: Object.freeze({
        url: request.url,
        method: request.method,
        body: Object.freeze({ ...request.body }),
      }),
      prStatus: submitted.status,
      manifestDigest,
      lfsRequired,
      steps: Object.freeze([...steps]),
    });
  };

  const converge = async (event: SkillMergeEvent): Promise<ConvergenceResult> => {
    if (!isObject(event) || !Number.isInteger((event as { seq?: unknown }).seq)
      || (event as { seq: number }).seq <= 0) {
      return Object.freeze({
        ok: false, headDigest: null, code: NODE_ERRORS.CALLBACK_INVALID,
        detail: 'convergence requires a merge event with a positive sequence',
      });
    }
    const fetched = git.execute({ subcommand: 'fetch', args: ['origin', remote.mainBranch] });
    if (!fetched.ok) {
      return Object.freeze({
        ok: false, headDigest: null, code: fetched.code as string,
        detail: `fetch failed: ${fetched.stderr}`,
      });
    }
    const head = git.execute({ subcommand: 'rev-parse', args: [`origin/${remote.mainBranch}`] });
    if (!head.ok) {
      return Object.freeze({
        ok: false, headDigest: null, code: head.code as string,
        detail: `rev-parse failed: ${head.stderr}`,
      });
    }
    return Object.freeze({ ok: true, headDigest: head.stdout.trim(), code: null, detail: null });
  };

  return Object.freeze({
    profiles: SKILL_WORKFLOW_PROFILES,
    specs: SKILL_WORKFLOW_PROFILE_SPECS,
    propose,
    converge,
  });
}
