// Access denial feedback for the skills lifecycle: an advisory guardrail span,
// the SkillOpt refinement signal and the SkillLens veto verdict over verified
// denial records. The pure projections live in `@agentix-e/operon-specs`;
// this module injects the package's canonical SHA-256 hash.

import {
  denialSkillLensVerdict, denialSkillOptSignal, denialSpan,
} from '@agentix-e/operon-specs';
import { hashCanonicalJson } from './hash.mjs';

export function denialSpanOf(record) {
  return denialSpan(record, hashCanonicalJson);
}

export function skillOptSignalFromDenials(input) {
  return denialSkillOptSignal(input, hashCanonicalJson);
}

export function skillLensVerdictFromDenials(input) {
  return denialSkillLensVerdict(input, hashCanonicalJson);
}
