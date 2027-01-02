// Resource2Skill front-end barrel: evidence, five gates, wiki package and the
// four-stage pipeline over one injected distill provider.

export {
  RESOURCE2SKILL_DEFAULTS, Resource2SkillError, extractResourceEvidence, sampleKeyframes,
} from './evidence.js';
export type {
  Resource2SkillKind, ResourceEvidenceKind, ResourceSource, ResourceSourceFile, ResourceSourceFrame,
  ResourceEvidence, ResourceEvidenceSegment, ResourceEvidenceFile, ResourceEvidenceFrame,
  ResourceEvidenceAnnotation, ResourceEvidenceOperation, KeyframeSample,
} from './evidence.js';
export {
  SKILL_ACCEPT_GATES, candidateDedupDigest, evaluateResourceAcceptance,
} from './acceptance.js';
export type {
  SkillAcceptGate, SkillDistillKind, SkillDistillVerification,
  ResourceAcceptanceGateResult, ResourceDuplicateRef, ResourceAcceptanceOutcome,
  ResourceWikiNode, ResourceWikiListing, ResourceAcceptanceInput,
} from './acceptance.js';
export { buildResourceWikiPackage } from './package.js';
export type {
  ResourceWikiFile, ResourceWikiMeta, ResourceWikiManifestLocation, ResourceWikiManifest,
  ResourceWikiPackage, ResourceWikiPackageInput,
} from './package.js';
export {
  RESOURCE2SKILL_STAGES, createSkillDistillRegistry, createDeterministicDistillProvider,
  createResource2Skill,
} from './distill.js';
export type {
  Resource2SkillStage, SkillDistillImageRef, SkillDistillRequest, SkillDistillProvider,
  SkillDistillRegistry, VisionProviderLike, Resource2SkillOptions, Resource2SkillRunInput,
  Resource2SkillStageRecord, Resource2SkillResult, Resource2Skill,
} from './distill.js';
