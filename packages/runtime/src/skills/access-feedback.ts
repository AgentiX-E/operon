// Access denial feedback for the skills lifecycle: an advisory guardrail span,
// the SkillOpt refinement signal and the SkillLens veto verdict over verified
// denial records. The pure projections live in `@agentix-e/operon-specs`;
// this module injects the package's canonical SHA-256 hash.

import {
  denialSkillLensVerdict, denialSkillOptSignal, denialSpan,
} from '@agentix-e/operon-specs';
import type {
  AccessDenialRecord, DenialSkillLensInput, DenialSkillLensVerdict,
  DenialSkillOptInput, DenialSkillOptSignal, DenialSpan,
} from '@agentix-e/operon-specs';
import { hashCanonicalJson } from './hash.js';

export function denialSpanOf(record: AccessDenialRecord): DenialSpan {
  return denialSpan(record, hashCanonicalJson);
}

export function skillOptSignalFromDenials(input: DenialSkillOptInput): DenialSkillOptSignal {
  return denialSkillOptSignal(input, hashCanonicalJson);
}

export function skillLensVerdictFromDenials(input: DenialSkillLensInput): DenialSkillLensVerdict {
  return denialSkillLensVerdict(input, hashCanonicalJson);
}
