// Minimal git tool surface for skill workflows: 8 allowed subcommands,
// 15 forbidden subcommands, a purified environment, credential-helper
// injection through GIT_CONFIG_COUNT and output redaction.
//
// The tool never accepts an injected `-c` or `--exec-path`: configuration is
// built by the host (credential helper + author identity), never by the model.

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { NodeError, NODE_ERRORS } from '../errors.js';
import type { GitRemoteConfig } from './git-config.js';

export const GIT_ALLOWED_SUBCOMMANDS = Object.freeze([
  'status', 'rev-parse', 'log', 'switch', 'add', 'commit', 'push', 'fetch',
] as const);

export const GIT_FORBIDDEN_SUBCOMMANDS = Object.freeze([
  'clone', 'config', 'credential', 'credential-store', 'filter-branch', 'fsck', 'gc',
  'hook', 'rebase', 'remote', 'reset', 'clean', 'submodule', 'filter', 'worktree',
] as const);

/** The only inherited environment keys the git process receives. */
export const GIT_ENV_ALLOWLIST = Object.freeze([
  'PATH', 'HOME', 'GIT_TERMINAL_PROMPT', 'GIT_SSH_COMMAND', 'LANG', 'LC_ALL',
] as const);

export const GIT_COMMIT_MESSAGE = /^skill:[a-z0-9][a-z0-9-]*:[0-9a-f]{12}$/;

export interface GitToolOptions {
  readonly cwd: string;
  readonly remote?: GitRemoteConfig;
  /** Path to a 0600 file holding the token; the git credential helper reads it. */
  readonly credentialFile?: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface GitToolInput {
  readonly subcommand: string;
  readonly args?: readonly string[];
}

export interface GitToolResult {
  readonly ok: boolean;
  readonly subcommand: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: string | null;
  readonly reason?: string;
}

export interface GitToolDescriptor {
  readonly name: 'git';
  readonly description: string;
  readonly allowedSubcommands: readonly string[];
  readonly forbiddenSubcommands: readonly string[];
}

export interface GitTool {
  readonly descriptor: GitToolDescriptor;
  execute(input: GitToolInput): GitToolResult;
  redact(text: string): string;
  buildEnv(): Record<string, string>;
}

const SECRET_PATTERNS: readonly RegExp[] = Object.freeze([
  /(https?:\/\/)([^/\s:@]+)(?::[^/\s@]*)?@/g,
  /(Authorization:\s*(?:Bearer|token)\s+)[^\s]+/gi,
  /(PRIVATE-TOKEN:\s*)[^\s]+/gi,
  /\b(?:(?:ghp|gho|ghu|ghs|github_pat|glpat)[_-])[A-Za-z0-9_-]{8,}\b/g,
]);

/** Redact URL userinfo, auth headers and known token shapes from output. */
export function redactGitOutput(text: string, secrets: readonly string[] = []): string {
  let output = String(text);
  for (const secret of secrets) {
    if (secret.length > 0) output = output.split(secret).join('***');
  }
  output = output.replace(SECRET_PATTERNS[0]!, '$1***@');
  output = output.replace(SECRET_PATTERNS[1]!, '$1***');
  output = output.replace(SECRET_PATTERNS[2]!, '$1***');
  output = output.replace(SECRET_PATTERNS[3]!, '***');
  return output;
}

const CREDENTIAL_HELPER = '!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$(cat "$OPERON_GIT_CREDENTIAL_FILE")"; }; f';

const forbiddenArgReason = (subcommand: string, args: readonly string[]): string | null => {
  for (const arg of args) {
    // `git switch -c <branch>` creates a branch; every other use of `-c`
    // injects configuration and is denied.
    if (arg === '-c' && subcommand !== 'switch') {
      return `argument ${arg} would inject configuration or a transport program`;
    }
    if (arg.startsWith('--config-env') || arg === '--exec-path' || arg.startsWith('--exec-path=')
      || arg.startsWith('--upload-pack') || arg.startsWith('--receive-pack')) {
      return `argument ${arg} would inject configuration or a transport program`;
    }
    if (arg === '--no-verify' || arg === '-n') return `argument ${arg} would skip repository hooks`;
  }
  return null;
};

const isForcePush = (args: readonly string[]): boolean => args.some((arg) =>
  arg === '--force' || arg === '-f' || arg === '--force-with-lease' || arg === '--force-if-includes'
  || arg.startsWith('--force-with-lease='));

const targetsMainBranch = (args: readonly string[], mainBranch: string): boolean => {
  const ref = `refs/heads/${mainBranch}`;
  return args.some((arg) => {
    if (arg === mainBranch || arg === ref || arg === `HEAD:${mainBranch}` || arg === `HEAD:${ref}`) return true;
    const colon = arg.lastIndexOf(':');
    const destination = colon >= 0 ? arg.slice(colon + 1) : '';
    return destination === mainBranch || destination === ref;
  });
};

function validateSubcommandAndArgs(
  input: GitToolInput,
  mainBranch: string,
  featurePrefix: string,
): { ok: true; subcommand: string; args: string[] } | { ok: false; reason: string } {
  if (input === null || typeof input !== 'object' || typeof input.subcommand !== 'string') {
    return { ok: false, reason: 'input needs a string subcommand' };
  }
  const subcommand = input.subcommand;
  if (!(GIT_ALLOWED_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    const forbidden = (GIT_FORBIDDEN_SUBCOMMANDS as readonly string[]).includes(subcommand);
    return { ok: false, reason: forbidden ? `subcommand ${subcommand} is forbidden` : `unknown subcommand ${subcommand}` };
  }
  const rawArgs = input.args ?? [];
  if (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== 'string')) {
    return { ok: false, reason: 'args must be an array of strings' };
  }
  const args = [...(rawArgs as string[])];
  const unsafe = forbiddenArgReason(subcommand, args);
  if (unsafe !== null) return { ok: false, reason: unsafe };
  if (subcommand === 'push') {
    if (isForcePush(args)) return { ok: false, reason: 'force push is forbidden' };
    if (args.some((arg) => arg.startsWith('+'))) return { ok: false, reason: 'force refspec is forbidden' };
    if (targetsMainBranch(args, mainBranch)) return { ok: false, reason: `pushing to ${mainBranch} is forbidden` };
  }
  if (subcommand === 'switch') {
    if (args.includes('-C')) return { ok: false, reason: 'switch -C would reset an existing branch' };
    const flag = args.findIndex((arg) => arg === '-c');
    const branch = flag >= 0 ? args[flag + 1] : args.find((arg) => !arg.startsWith('-'));
    if (branch === undefined) return { ok: false, reason: 'switch needs a branch name' };
    if (!branch.startsWith(featurePrefix) || branch === mainBranch) {
      return { ok: false, reason: `branch ${branch} is not a ${featurePrefix} feature branch` };
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return { ok: false, reason: 'branch name has invalid characters' };
  }
  if (subcommand === 'commit') {
    if (!args.includes('-m')) return { ok: false, reason: 'commit requires -m <message>' };
    const index = args.indexOf('-m');
    const message = args[index + 1];
    if (typeof message !== 'string' || !GIT_COMMIT_MESSAGE.test(message)) {
      return { ok: false, reason: 'commit message must match skill:<name>:<12hex>' };
    }
  }
  if (subcommand === 'add') {
    if (args.some((arg) => arg.startsWith('/') || arg.split('/').includes('..'))) {
      return { ok: false, reason: 'add paths must stay inside the repository' };
    }
  }
  return { ok: true, subcommand, args };
}

/**
 * Create the host git tool. Construction validates options and the credential
 * file mode (must be 0600); `execute` enforces policy before spawning git.
 */
export function createGitTool(options: GitToolOptions): GitTool {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, 'git tool options must be an object');
  }
  if (typeof options.cwd !== 'string' || options.cwd.length === 0) {
    throw new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, 'git tool requires a non-empty cwd');
  }
  const mainBranch = options.remote?.mainBranch ?? 'main';
  const featurePrefix = options.remote?.featurePrefix ?? 'skill/';
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, 'timeoutMs must be a positive number');
  }
  if (options.credentialFile !== undefined) {
    let mode = 0;
    try {
      mode = statSync(options.credentialFile).mode & 0o777;
    } catch {
      throw new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, 'credentialFile does not exist', { credentialFile: options.credentialFile });
    }
    if ((mode & 0o077) !== 0) {
      throw new NodeError(NODE_ERRORS.GIT_CONFIG_INVALID, 'credentialFile must be mode 0600', { mode: mode.toString(8) });
    }
  }
  const authorName = options.authorName ?? 'Operon';
  const authorEmail = options.authorEmail ?? 'operon@localhost';
  const descriptor: GitToolDescriptor = Object.freeze({
    name: 'git',
    description: 'Minimal git surface: status, rev-parse, log, switch, add, commit, push, fetch.',
    allowedSubcommands: GIT_ALLOWED_SUBCOMMANDS,
    forbiddenSubcommands: GIT_FORBIDDEN_SUBCOMMANDS,
  });

  const buildEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const key of GIT_ENV_ALLOWLIST) {
      const value = options.env?.[key] ?? process.env[key];
      if (typeof value === 'string') env[key] = value;
    }
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_AUTHOR_NAME = authorName;
    env.GIT_AUTHOR_EMAIL = authorEmail;
    env.GIT_COMMITTER_NAME = authorName;
    env.GIT_COMMITTER_EMAIL = authorEmail;
    if (options.credentialFile !== undefined) {
      env.OPERON_GIT_CREDENTIAL_FILE = options.credentialFile;
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'credential.helper';
      env.GIT_CONFIG_VALUE_0 = CREDENTIAL_HELPER;
    }
    return env;
  };

  return Object.freeze({
    descriptor,
    buildEnv,
    redact(text: string): string {
      return redactGitOutput(text);
    },
    execute(input: GitToolInput): GitToolResult {
      const validated = validateSubcommandAndArgs(input, mainBranch, featurePrefix);
      if (!validated.ok) {
        return Object.freeze({
          ok: false,
          subcommand: typeof input?.subcommand === 'string' ? input.subcommand : '',
          args: Object.freeze(Array.isArray(input?.args) ? [...(input.args as string[])] : []),
          exitCode: 1,
          stdout: '',
          stderr: validated.reason,
          code: NODE_ERRORS.GIT_TOOL_DENIED,
          reason: validated.reason,
        });
      }
      const result = spawnSync('git', [validated.subcommand, ...validated.args], {
        cwd: options.cwd,
        env: buildEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      });
      const error = result.error as NodeJS.ErrnoException | undefined;
      const timedOut = error?.code === 'ETIMEDOUT';
      const exitCode = timedOut ? 124 : (result.status ?? 1);
      const stdout = redactGitOutput(result.stdout ?? '');
      const stderr = redactGitOutput([result.stderr ?? '', error === undefined ? '' : error.message].filter(Boolean).join('\n').trim());
      return Object.freeze({
        ok: exitCode === 0 && error === undefined,
        subcommand: validated.subcommand,
        args: Object.freeze(validated.args),
        exitCode,
        stdout,
        stderr,
        code: exitCode === 0 && error === undefined ? null : NODE_ERRORS.GIT_TOOL_DENIED,
      });
    },
  });
}
