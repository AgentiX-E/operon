// Host-side package plane: detect declarations, resolve them with the standard
// package managers, and describe a read-only view for the sandbox.
//
// Package management never happens inside the sandbox. The three supported
// declaration sources are the only dependency inputs:
//   scripts/requirements.txt   -> python3 -m pip install -r requirements.txt
//   scripts/package.json       -> npm install
//   SANDBOX PEP 723 block      -> uv run <script>
// Names are never mapped and artifacts are never downloaded by hand.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';

export const PEP723_START = /^#\s*\/\/\/\s*script\s*$/;
export const PEP723_END = /^#\s*\/\/\/\s*$/;

export interface Pep723Declaration {
  readonly path: string;
  readonly script: string;
  readonly dependencies: readonly string[];
  readonly requiresPython: string | null;
}

export interface PackageDetection {
  readonly skillDir: string;
  readonly scriptsDir: string;
  readonly scriptsFiles: readonly string[];
  readonly requirements: { readonly path: string; readonly text: string } | null;
  readonly packageJson: { readonly path: string; readonly raw: string; readonly parsed: Readonly<Record<string, unknown>> } | null;
  readonly pep723: readonly Pep723Declaration[];
  readonly present: {
    readonly requirements: boolean;
    readonly packageJson: boolean;
    readonly pep723: boolean;
  };
  readonly sources: readonly string[];
}

export interface PackageStepResult {
  readonly source: 'pip' | 'npm' | 'uv';
  readonly command: readonly string[];
  readonly cwd: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

export interface PackageSbomEntry {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
}

export interface PackageResolution {
  readonly ok: boolean;
  readonly code: string | null;
  readonly skillDir: string;
  readonly scriptsDir: string;
  readonly steps: readonly PackageStepResult[];
  readonly sbom: readonly PackageSbomEntry[];
  readonly problems: readonly string[];
  readonly digest: string;
}

export interface PipReportEntry {
  readonly metadata?: { readonly name?: unknown; readonly version?: unknown };
  readonly download_info?: { readonly archive_info?: { readonly hashes?: { readonly sha256?: unknown } } };
}

/**
 * Parse a `pip install --report` document into SBOM entries. Distributions
 * built from a directory carry no archive hash, so those fall back to a
 * digest of the name and version like npm entries do.
 */
export function parsePipReport(text: string): readonly PackageSbomEntry[] {
  const parsed = JSON.parse(text) as unknown;
  if (!isObject(parsed) || !Array.isArray(parsed.install)) return [];
  const entries: PackageSbomEntry[] = [];
  for (const raw of parsed.install as unknown[]) {
    if (!isObject(raw) || !isObject(raw.metadata)) continue;
    const entry = raw as unknown as PipReportEntry;
    const name = entry.metadata?.name;
    const version = entry.metadata?.version;
    if (typeof name !== 'string' || name.length === 0) continue;
    if (typeof version !== 'string' || version.length === 0) continue;
    const sha256 = entry.download_info?.archive_info?.hashes?.sha256;
    entries.push(Object.freeze({
      name,
      version,
      digest: typeof sha256 === 'string' && sha256.length > 0 ? sha256 : hash({ name, version }),
    }));
  }
  return Object.freeze(entries);
}

export interface PackageMountView {
  readonly mounts: ReadonlyArray<{ readonly source: string; readonly mode: 'read-only-overlay' }>;
  readonly packageManager: 'host';
  readonly sbomDigest: string;
  readonly sbom: readonly PackageSbomEntry[];
}

export interface PackagePlaneOptions {
  readonly offline?: boolean;
  readonly timeoutMs?: number;
  readonly pythonTargetDir?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface PackagePlane {
  detect(skillDir: string): PackageDetection;
  resolve(detection: PackageDetection, overrides?: { readonly offline?: boolean }): PackageResolution;
  mount(resolution: PackageResolution): PackageMountView;
}

interface SpawnResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const fail = (code: string, message: string, details: Record<string, unknown> = {}): NodeError =>
  new NodeError(code, message, details);

/** Parse a PEP 723 inline script block from python source; null when absent. */
export function parsePep723(text: string): { dependencies: string[]; requiresPython: string | null } | null {
  const lines = text.split('\n');
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (PEP723_START.test(lines[index] as string)) { start = index; break; }
  }
  if (start < 0) return null;
  const collected: string[] = [];
  let closed = false;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (PEP723_END.test(line)) { closed = true; break; }
    collected.push(line.replace(/^#\s?/, ''));
  }
  if (!closed) return null;
  const block = collected.join('\n');
  // Linear scanning instead of lazy-quantifier regexes: a PEP 723 block is
  // untrusted text and a backtracking pattern could go polynomial on it.
  const dependencies: string[] = [];
  const depIndex = block.indexOf('dependencies');
  if (depIndex >= 0) {
    const afterKey = block.slice(depIndex + 'dependencies'.length);
    const eq = afterKey.indexOf('=');
    if (eq >= 0) {
      const afterEq = afterKey.slice(eq + 1).trimStart();
      if (afterEq.startsWith('[')) {
        const close = afterEq.indexOf(']');
        if (close > 0) {
          const body = afterEq.slice(1, close);
          let quoteStart = -1;
          for (let index = 0; index < body.length; index += 1) {
            const char = body[index] as string;
            if (char !== '"' && char !== "'") continue;
            if (quoteStart < 0) {
              quoteStart = index;
            } else if (body[quoteStart] === char) {
              const value = body.slice(quoteStart + 1, index);
              if (value.length > 0) dependencies.push(value);
              quoteStart = -1;
            }
          }
        }
      }
    }
  }
  let requiresPython: string | null = null;
  const pyIndex = block.indexOf('requires-python');
  if (pyIndex >= 0) {
    const afterKey = block.slice(pyIndex + 'requires-python'.length);
    const eq = afterKey.indexOf('=');
    if (eq >= 0) {
      const afterEq = afterKey.slice(eq + 1).trimStart();
      const quote = afterEq[0];
      if (quote === '"' || quote === "'") {
        const close = afterEq.indexOf(quote, 1);
        if (close > 0) requiresPython = afterEq.slice(1, close);
      }
    }
  }
  return { dependencies, requiresPython };
}

function collectNpmSbom(
  tree: Record<string, unknown>,
  out: Map<string, PackageSbomEntry>,
): void {
  const dependencies = tree.dependencies;
  if (!isObject(dependencies)) return;
  for (const name of Object.keys(dependencies).sort()) {
    const entry = dependencies[name];
    const version = isObject(entry) && typeof entry.version === 'string' ? entry.version : 'unknown';
    out.set(`${name}@${version}`, { name, version, digest: hash({ name, version }) });
    if (isObject(entry)) collectNpmSbom(entry, out);
  }
}

export interface NpmListingParse {
  readonly ok: boolean;
  readonly sbom: readonly PackageSbomEntry[];
  readonly problems: readonly string[];
}

/**
 * Interpret `npm ls --offline --json --all`: the `problems` array is part of
 * the contract and a non-empty array is a failure even when the tree parses.
 */
export function parseNpmListing(stdout: string): NpmListingParse {
  let tree: unknown;
  try {
    tree = JSON.parse(stdout);
  } catch (error) {
    return Object.freeze({
      ok: false, sbom: Object.freeze([]),
      problems: Object.freeze([`npm ls output is not JSON: ${(error as Error).message}`]),
    });
  }
  if (!isObject(tree)) {
    return Object.freeze({
      ok: false, sbom: Object.freeze([]),
      problems: Object.freeze(['npm ls output must be a JSON object']),
    });
  }
  if (Array.isArray(tree.problems) && tree.problems.length > 0) {
    const problems = tree.problems.map((entry) => String(entry));
    return Object.freeze({ ok: false, sbom: Object.freeze([]), problems: Object.freeze(problems) });
  }
  const out = new Map<string, PackageSbomEntry>();
  collectNpmSbom(tree, out);
  return Object.freeze({
    ok: true,
    sbom: Object.freeze([...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))),
    problems: Object.freeze([]),
  });
}

function runCommand(
  command: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): SpawnResult {
  const [bin, ...args] = command;
  const result = spawnSync(bin as string, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = error?.code === 'ETIMEDOUT';
  const exitCode = timedOut ? 124 : (result.status ?? 1);
  const stderr = [result.stderr ?? '', error === undefined ? '' : error.message].filter(Boolean).join('\n').trim();
  return {
    exitCode,
    stdout: result.stdout ?? '',
    stderr,
    ok: exitCode === 0 && error === undefined,
  };
}

/**
 * Create the package plane. Construction validates options once; every
 * operation is deterministic given the skill directory and the declared files.
 */
export function createPackagePlane(options: PackagePlaneOptions = {}): PackagePlane {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package plane options must be an object');
  }
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'timeoutMs must be a positive number');
  }
  const baseEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(options.env ?? {}),
  };

  const detect = (skillDir: string): PackageDetection => {
    if (typeof skillDir !== 'string' || skillDir.length === 0) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'skillDir must be a non-empty string');
    }
    let isDir = false;
    try {
      isDir = statSync(skillDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, `skill directory not found: ${skillDir}`, { skillDir });
    const scriptsDir = join(skillDir, 'scripts');
    let scriptsFiles: string[] = [];
    if (existsSync(scriptsDir) && statSync(scriptsDir).isDirectory()) {
      scriptsFiles = readdirSync(scriptsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
    }
    const requirementsPath = join(scriptsDir, 'requirements.txt');
    const requirements = scriptsFiles.includes('requirements.txt')
      ? { path: requirementsPath, text: readFileSync(requirementsPath, 'utf8') }
      : null;
    let packageJson: PackageDetection['packageJson'] = null;
    if (scriptsFiles.includes('package.json')) {
      const path = join(scriptsDir, 'package.json');
      const raw = readFileSync(path, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, `invalid package.json: ${(error as Error).message}`, { path });
      }
      if (!isObject(parsed)) throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'package.json must be an object', { path });
      packageJson = { path, raw, parsed };
    }
    const pep723: Pep723Declaration[] = [];
    for (const name of scriptsFiles) {
      if (!name.endsWith('.py')) continue;
      const path = join(scriptsDir, name);
      const parsed = parsePep723(readFileSync(path, 'utf8'));
      if (parsed === null) continue;
      pep723.push({
        path,
        script: name,
        dependencies: Object.freeze(parsed.dependencies),
        requiresPython: parsed.requiresPython,
      });
    }
    const sources: string[] = [];
    if (requirements !== null) sources.push('pip:requirements.txt');
    if (packageJson !== null) sources.push('npm:package.json');
    for (const entry of pep723) sources.push(`uv:scripts/${entry.script}`);
    return Object.freeze({
      skillDir,
      scriptsDir,
      scriptsFiles: Object.freeze(scriptsFiles),
      requirements: requirements === null ? null : Object.freeze(requirements),
      packageJson,
      pep723: Object.freeze(pep723),
      present: Object.freeze({
        requirements: requirements !== null,
        packageJson: packageJson !== null,
        pep723: pep723.length > 0,
      }),
      sources: Object.freeze(sources),
    });
  };

  const resolve = (
    detection: PackageDetection,
    overrides: { readonly offline?: boolean } = {},
  ): PackageResolution => {
    if (!isObject(detection) || typeof detection.skillDir !== 'string' || typeof detection.scriptsDir !== 'string'
      || !Array.isArray(detection.sources) || !Array.isArray(detection.pep723)) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'resolve requires a detection from detect()');
    }
    const offline = overrides.offline ?? options.offline ?? false;
    const steps: PackageStepResult[] = [];
    const sbom = new Map<string, PackageSbomEntry>();
    const problems: string[] = [];
    const scriptsDir = detection.scriptsDir;
    const run = (source: PackageStepResult['source'], command: readonly string[]): SpawnResult => {
      const outcome = runCommand(command, scriptsDir, baseEnv, timeoutMs);
      steps.push(Object.freeze({
        source,
        command: Object.freeze([...command]),
        cwd: scriptsDir,
        exitCode: outcome.exitCode,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        ok: outcome.ok,
      }));
      if (!outcome.ok) problems.push(`${source}: exit ${outcome.exitCode}`);
      return outcome;
    };

    if (detection.requirements !== null) {
      const target = options.pythonTargetDir ?? join(detection.skillDir, '.operon', 'packages', 'python');
      // pip writes an install report so every installed distribution lands in
      // the SBOM with its version and, when the artifact carries one, its hash.
      const reportDir = mkdtempSync(join(tmpdir(), 'operon-pip-report-'));
      const reportPath = join(reportDir, 'report.json');
      try {
        const command = [
          'python3', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input',
          '--no-build-isolation', '--report', reportPath,
          ...(offline ? ['--no-index'] : []),
          '--target', target,
          '-r', 'requirements.txt',
        ];
        const outcome = run('pip', command);
        if (outcome.ok) {
          try {
            for (const entry of parsePipReport(readFileSync(reportPath, 'utf8'))) {
              sbom.set(`${entry.name}@${entry.version}`, entry);
            }
          } catch {
            // The report is additive SBOM evidence; a missing report cannot
            // turn a successful install into a failure.
          }
        }
      } finally {
        rmSync(reportDir, { recursive: true, force: true });
      }
    }
    if (detection.packageJson !== null) {
      const installed = run('npm', ['npm', 'install', '--no-audit', '--no-fund', ...(offline ? ['--offline'] : [])]);
      if (installed.ok) {
        const listed = run('npm', ['npm', 'ls', '--offline', '--json', '--all']);
        if (listed.ok) {
          const parsed = parseNpmListing(listed.stdout);
          if (!parsed.ok) {
            const message = parsed.problems.join('; ');
            problems.push(`npm: ${message}`);
            steps.push(Object.freeze({
              source: 'npm',
              command: Object.freeze(['npm', 'ls', '--offline', '--json', '--all']),
              cwd: scriptsDir,
              exitCode: 1,
              stdout: listed.stdout,
              stderr: message,
              ok: false,
            }));
          } else {
            for (const entry of parsed.sbom) sbom.set(`${entry.name}@${entry.version}`, entry);
          }
        }
      }
    }
    for (const entry of detection.pep723) {
      const command = ['uv', 'run', '--no-project', ...(offline ? ['--offline'] : []), entry.script];
      run('uv', command);
    }
    const sbomEntries = Object.freeze([...sbom.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)));
    const ok = steps.every((step) => step.ok);
    const resolution: PackageResolution = {
      ok,
      code: ok ? null : NODE_ERRORS.PACKAGE_RESOLVE,
      skillDir: detection.skillDir,
      scriptsDir,
      steps: Object.freeze(steps),
      sbom: sbomEntries,
      problems: Object.freeze(problems),
      digest: hash({ ok, steps: steps.map((step) => ({ source: step.source, exitCode: step.exitCode })), sbom: sbomEntries }),
    };
    return Object.freeze(resolution);
  };

  const mount = (resolution: PackageResolution): PackageMountView => {
    if (!isObject(resolution) || typeof resolution.ok !== 'boolean' || !Array.isArray(resolution.sbom)) {
      throw fail(NODE_ERRORS.PACKAGE_PLANE_INVALID, 'mount requires a resolution from resolve()');
    }
    if (!resolution.ok) {
      throw fail(NODE_ERRORS.PACKAGE_RESOLVE, 'cannot mount unresolved packages', {
        problems: [...(resolution.problems ?? [])],
      });
    }
    return Object.freeze({
      mounts: Object.freeze([{ source: resolution.scriptsDir, mode: 'read-only-overlay' as const }]),
      packageManager: 'host' as const,
      sbomDigest: hash(resolution.sbom),
      sbom: resolution.sbom,
    });
  };

  return Object.freeze({ detect, resolve, mount });
}
