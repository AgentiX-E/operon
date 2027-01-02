// Resource2Skill front-end, stage 4: build the multi-modal wiki directory.
//
// Pure and in-memory: the caller materializes the returned file list. Every
// package carries SKILL.md, meta.json, references/overview.md and
// source/manifest.json, and adds scripts/ only for verified code, assets/
// visual.md for declared visual evidence and api/operations.json for the api
// branch. Nothing here writes to disk or the wiki.

import { RESOURCE2SKILL_ERRORS, RESOURCE2SKILL_WIKI_SCHEMA } from '@agentix-e/operon-specs';
import type {
  SkillDistillCandidate, SkillDistillKind, SkillDistillVerification,
} from '@agentix-e/operon-specs';
import { hash } from '../hash.js';
import { Resource2SkillError } from './evidence.js';
import type { ResourceEvidence } from './evidence.js';
import type { ResourceAcceptanceOutcome } from './acceptance.js';

export interface ResourceWikiFile {
  readonly path: string;
  readonly content: string;
}

export interface ResourceWikiMeta {
  readonly schema: typeof RESOURCE2SKILL_WIKI_SCHEMA;
  readonly domainPath: readonly string[];
  readonly kind: SkillDistillKind;
  readonly verification: SkillDistillVerification;
  readonly provenance: {
    readonly resourceKind: string;
    readonly source: string;
    readonly title: string;
    readonly evidenceDigest: string;
    readonly candidateDigest: string;
    readonly distillProviderId: string | null;
  };
}

export interface ResourceWikiManifestLocation {
  readonly locator: string;
  readonly kind: string;
  readonly chars: number;
}

export interface ResourceWikiManifest {
  readonly schema: typeof RESOURCE2SKILL_WIKI_SCHEMA;
  readonly resource: {
    readonly kind: string;
    readonly source: string;
    readonly title: string;
  };
  readonly evidenceDigest: string;
  readonly locators: readonly ResourceWikiManifestLocation[];
  readonly catalogDigest: string | null;
}

export interface ResourceWikiPackage {
  readonly files: readonly ResourceWikiFile[];
  readonly extras: readonly ResourceWikiFile[];
  readonly skillText: string;
  readonly meta: ResourceWikiMeta;
  readonly manifest: ResourceWikiManifest;
  readonly digest: string;
}

export interface ResourceWikiPackageInput {
  readonly evidence: ResourceEvidence;
  readonly acceptance: ResourceAcceptanceOutcome;
  readonly providerId?: string;
}

const SCRIPT_EXT: Readonly<Record<string, string>> = Object.freeze({
  js: 'js', javascript: 'js', ts: 'ts', typescript: 'ts', json: 'json',
  bash: 'sh', shell: 'sh', sh: 'sh', py: 'py', md: 'md', yaml: 'yml',
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function packageFail(message: string): never {
  throw new Resource2SkillError(RESOURCE2SKILL_ERRORS.CANDIDATE, message);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clip(value: string, max: number): string {
  const single = oneLine(value);
  return single.length <= max ? single : `${single.slice(0, max - 3)}...`;
}

function scriptExtension(language: string): string {
  return SCRIPT_EXT[language.toLowerCase()] ?? 'txt';
}

function skillDocument(candidate: SkillDistillCandidate): string {
  const lines: string[] = [
    '---',
    `name: ${candidate.name}`,
    `description: ${oneLine(candidate.description)}`,
    '---',
    '',
    `# ${candidate.name}`,
    '',
    oneLine(candidate.whenToUse ?? candidate.description),
    '',
  ];
  candidate.steps.forEach((step, index) => {
    lines.push(`${String(index + 1)}. ${oneLine(step.description)}`);
  });
  lines.push('');
  return lines.join('\n');
}

function overviewDocument(evidence: ResourceEvidence): string {
  const lines: string[] = [
    `# ${evidence.title}`,
    '',
    `- resource: ${evidence.kind} ${evidence.source}`,
    `- evidence digest: ${evidence.digest}`,
    '',
    '## Segments',
    '',
  ];
  for (const segment of evidence.segments) {
    lines.push(`- \`${segment.locator}\` (${segment.kind}): ${clip(segment.text, 120)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function manifestOf(evidence: ResourceEvidence): ResourceWikiManifest {
  const locators: ResourceWikiManifestLocation[] = [];
  const seen = new Set<string>();
  for (const segment of evidence.segments) {
    if (seen.has(segment.locator)) continue;
    seen.add(segment.locator);
    locators.push(Object.freeze({
      locator: segment.locator, kind: segment.kind, chars: segment.text.length,
    }));
  }
  for (const file of evidence.files) {
    if (seen.has(file.locator)) continue;
    seen.add(file.locator);
    locators.push(Object.freeze({ locator: file.locator, kind: 'file', chars: 0 }));
  }
  return Object.freeze({
    schema: RESOURCE2SKILL_WIKI_SCHEMA,
    resource: Object.freeze({
      kind: evidence.kind, source: evidence.source, title: evidence.title,
    }),
    evidenceDigest: evidence.digest,
    locators: Object.freeze(locators),
    catalogDigest: evidence.catalogDigest,
  });
}

function visualDocument(evidence: ResourceEvidence): string {
  const lines: string[] = ['# Visual evidence', ''];
  for (const frame of evidence.frames) {
    lines.push(`- frame \`${frame.locator}\`: ${clip(frame.text, 120)}`);
  }
  for (const annotation of evidence.annotations) {
    lines.push(`- annotation \`${annotation.locator}\`: ${clip(annotation.text, 120)}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Build the deterministic multi-modal wiki directory for one accepted candidate. */
export function buildResourceWikiPackage(input: unknown): ResourceWikiPackage {
  if (!isRecord(input)) packageFail('resource wiki package input must be an object');
  for (const key of Object.keys(input)) {
    if (!['evidence', 'acceptance', 'providerId'].includes(key)) {
      packageFail(`resource wiki package input carries unknown field ${key}`);
    }
  }
  const evidenceRaw = input.evidence;
  if (!isRecord(evidenceRaw) || typeof evidenceRaw.digest !== 'string'
    || !Array.isArray(evidenceRaw.segments)) {
    packageFail('resource wiki package needs evidence');
  }
  const acceptanceRaw = input.acceptance;
  if (!isRecord(acceptanceRaw) || acceptanceRaw.ok !== true || !isRecord(acceptanceRaw.candidate)) {
    packageFail('resource wiki package needs a passing acceptance outcome');
  }
  let providerId: string | null = null;
  if (input.providerId !== undefined) {
    if (typeof input.providerId !== 'string' || input.providerId.trim().length === 0
      || input.providerId.length > 128) {
      packageFail('resource wiki package providerId must be a non-empty string');
    }
    providerId = input.providerId;
  }
  const evidence = evidenceRaw as unknown as ResourceEvidence;
  const acceptance = acceptanceRaw as unknown as ResourceAcceptanceOutcome;
  const candidate = acceptance.candidate;
  const domainPath = Object.freeze([...(candidate.domainPath ?? ['general'])]);
  const meta: ResourceWikiMeta = Object.freeze({
    schema: RESOURCE2SKILL_WIKI_SCHEMA,
    domainPath,
    kind: acceptance.kind,
    verification: acceptance.verification,
    provenance: Object.freeze({
      resourceKind: evidence.kind,
      source: evidence.source,
      title: evidence.title,
      evidenceDigest: evidence.digest,
      candidateDigest: hash(candidate),
      distillProviderId: providerId,
    }),
  });
  const manifest = manifestOf(evidence);
  const skillText = skillDocument(candidate);
  const files: ResourceWikiFile[] = [
    Object.freeze({ path: 'SKILL.md', content: skillText }),
    Object.freeze({ path: 'meta.json', content: `${JSON.stringify(meta, null, 2)}\n` }),
    Object.freeze({ path: 'references/overview.md', content: overviewDocument(evidence) }),
    Object.freeze({ path: 'source/manifest.json', content: `${JSON.stringify(manifest, null, 2)}\n` }),
  ];
  if (acceptance.verification === 'verified') {
    const blocks = candidate.codeBlocks ?? [];
    blocks.forEach((block, index) => {
      const path = `scripts/block-${String(index + 1)}.${scriptExtension(block.language)}`;
      files.push(Object.freeze({ path, content: block.source }));
    });
  }
  if (candidate.visual === true) {
    files.push(Object.freeze({ path: 'assets/visual.md', content: visualDocument(evidence) }));
  }
  if (evidence.kind === 'api') {
    const operations = evidence.operations.map((operation) => Object.freeze({
      operationId: operation.id,
      method: operation.method,
      path: operation.path,
      summary: operation.summary,
    }));
    const document = {
      schema: RESOURCE2SKILL_WIKI_SCHEMA,
      catalogDigest: evidence.catalogDigest,
      operations,
    };
    files.push(Object.freeze({
      path: 'api/operations.json', content: `${JSON.stringify(document, null, 2)}\n`,
    }));
  }
  const frozenFiles = Object.freeze(files);
  const extras = Object.freeze(frozenFiles.filter((file) => file.path !== 'SKILL.md'));
  return Object.freeze({
    files: frozenFiles,
    extras,
    skillText,
    meta,
    manifest,
    digest: hash(frozenFiles),
  });
}
