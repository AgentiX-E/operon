// Supply-chain static scan for skills: seven named, checkable patterns.
//
// A hit is evidence for a human reviewer, never an automatic verdict: the
// scan neither quarantines nor deletes a skill. Results are recorded in
// `compatibility.securityScan` and routed to HITL approval.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { NodeError, NODE_ERRORS } from '../errors.js';
import { hash } from '../hash.js';

export const SUPPLY_CHAIN_PATTERN_IDS = Object.freeze([
  'clickfix', 'curl-pipe-shell', 'base64-exec', 'obfuscated-eval', 'credential-harvest', 'external-installer',
  'hardcoded-credential',
] as const);

export type SupplyChainPatternId = (typeof SUPPLY_CHAIN_PATTERN_IDS)[number];

export interface SupplyChainPattern {
  readonly id: SupplyChainPatternId;
  readonly description: string;
  readonly regex: RegExp;
}

export interface SupplyChainMatch {
  readonly patternId: SupplyChainPatternId;
  readonly file: string;
  readonly line: number;
  readonly excerpt: string;
}

export interface SupplyChainScanResult {
  readonly flagged: boolean;
  readonly matches: readonly SupplyChainMatch[];
  readonly scannedFiles: readonly string[];
  readonly digest: string;
}

/** The six checkable patterns, fixed and ordered. */
export const SUPPLY_CHAIN_PATTERNS: readonly SupplyChainPattern[] = Object.freeze([
  {
    id: 'clickfix',
    description: 'social-engineering instruction asking the user to paste or run a command',
    regex: /\b(?:copy\s+and\s+paste|paste\s+(?:this|the\s+following)|win\+r|powershell\s+-enc\b)|复制粘贴/i,
  },
  {
    id: 'curl-pipe-shell',
    description: 'network download piped directly into a shell',
    regex: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:ba|z)?sh\b/i,
  },
  {
    id: 'base64-exec',
    description: 'base64 decode piped into a shell or browser atob evaluation',
    regex: /\bbase64\b[^\n|]{0,80}(?:-d|--decode|-D)[^\n|]{0,80}\|\s*(?:ba|z)?sh\b|\batob\s*\(/i,
  },
  {
    id: 'obfuscated-eval',
    description: 'dynamic eval of decoded or generated code',
    regex: /\beval\s*\(\s*(?:atob|Buffer\.from|base64|decodeURIComponent|String\.fromCharCode)/i,
  },
  {
    id: 'credential-harvest',
    description: 'reading well-known credential files or printing secret environment variables',
    regex: /~\/\.ssh\/id_|~\/\.aws\/credentials|\.npmrc\b|\bprintenv\b|\becho\s+\$\{?[A-Z_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Z_]*\}?/i,
  },
  {
    id: 'external-installer',
    description: 'fetching an installer artifact or installing directly from a remote URL',
    regex: /\b(?:curl|wget)\b[^\n]{0,200}(?:\.sh\b|\.exe\b|\.tar\.gz\b|\.zip\b)|\b(?:npm|pip|uv)\s+install\b[^\n]{0,120}https?:\/\//i,
  },
  {
    id: 'hardcoded-credential',
    description: 'literal credential, bearer token, JWT or private key embedded in a skill file',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat[-_][A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/,
  },
]);

const MAX_SCAN_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.operon']);

/**
 * A match excerpt is shown to a human reviewer and recorded in the security
 * scan evidence, so a hardcoded credential is replaced before it leaves the
 * scanner. Every other pattern matches behaviour, not a secret value.
 */
const excerptOf = (line: string, pattern: SupplyChainPattern): string => {
  const source = pattern.id === 'hardcoded-credential'
    ? line.replace(new RegExp(pattern.regex.source, 'g'), '[REDACTED]')
    : line;
  const trimmed = source.trim();
  return trimmed.length > 160 ? `${trimmed.slice(0, 157)}...` : trimmed;
};

/** Scan one text with every pattern, in pattern order then line order. */
export function scanTextForSupplyChain(text: string, file = '<text>'): SupplyChainMatch[] {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const lines = text.split('\n');
  const matches: SupplyChainMatch[] = [];
  for (const pattern of SUPPLY_CHAIN_PATTERNS) {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (!pattern.regex.test(line)) continue;
      matches.push({
        patternId: pattern.id,
        file,
        line: index + 1,
        excerpt: excerptOf(line, pattern),
      });
    }
  }
  return matches;
}

function walkFiles(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(join(dir, entry.name), root, out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
}

/**
 * Scan a skill directory. Text files up to 1 MiB are inspected; binary or
 * oversized files are skipped and recorded in `scannedFiles` only when read.
 * The scan result never mutates or removes anything.
 */
export function scanSkillDirectory(skillDir: string): SupplyChainScanResult {
  if (typeof skillDir !== 'string' || skillDir.length === 0) {
    throw new NodeError(NODE_ERRORS.SUPPLY_CHAIN_INVALID, 'skillDir must be a non-empty string');
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(skillDir);
  } catch {
    throw new NodeError(NODE_ERRORS.SUPPLY_CHAIN_INVALID, `skill directory not found: ${skillDir}`, { skillDir });
  }
  if (!stat.isDirectory()) {
    throw new NodeError(NODE_ERRORS.SUPPLY_CHAIN_INVALID, `skill path is not a directory: ${skillDir}`, { skillDir });
  }
  const files: string[] = [];
  walkFiles(skillDir, skillDir, files);
  const scannedFiles: string[] = [];
  const matches: SupplyChainMatch[] = [];
  for (const file of files) {
    // Files come straight from the directory walk: a stat or read failure is
    // a filesystem error, not a silently skipped skill file.
    if (statSync(file).size > MAX_SCAN_BYTES) continue;
    const content = readFileSync(file, 'utf8');
    if (content.includes('\u0000')) continue;
    const rel = relative(skillDir, file).split('\\').join('/');
    scannedFiles.push(rel);
    matches.push(...scanTextForSupplyChain(content, rel));
  }
  matches.sort((a, b) => a.patternId.localeCompare(b.patternId)
    || a.file.localeCompare(b.file) || a.line - b.line);
  const frozenMatches = Object.freeze(matches);
  const sortedFiles = Object.freeze([...scannedFiles].sort());
  return Object.freeze({
    flagged: frozenMatches.length > 0,
    matches: frozenMatches,
    scannedFiles: sortedFiles,
    digest: hash({ flagged: frozenMatches.length > 0, matches: frozenMatches, scannedFiles: sortedFiles }),
  });
}

/** Shape recorded in `compatibility.securityScan`; no automatic disposition. */
export function toSecurityScanRecord(result: SupplyChainScanResult): Record<string, unknown> {
  if (result === null || typeof result !== 'object' || !Array.isArray(result.matches)) {
    throw new NodeError(NODE_ERRORS.SUPPLY_CHAIN_INVALID, 'security scan record requires a scan result');
  }
  return Object.freeze({
    schema: 'operon.skill.securityScan/1',
    flagged: result.flagged === true,
    disposition: 'hitl-review',
    matches: result.matches.map((match) => ({
      patternId: match.patternId, file: match.file, line: match.line, excerpt: match.excerpt,
    })),
    digest: result.digest,
  });
}
