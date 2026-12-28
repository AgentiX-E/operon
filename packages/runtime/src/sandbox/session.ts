// Sandbox session: the port implementation injected into agents and skills.
//
// The gateway validates and admits one eleven-field request. A session is the
// narrow port view of that gateway: it exposes only `run(request)` and
// returns the byte-shaped result declared in `@agentix-e/operon-specs`, so a
// consumer depends on the port contract rather than on the gateway object.

import { createSandboxGateway } from './gateway.js';
import type { SandboxGateway, SandboxGatewayOptions } from './gateway.js';
import type { SandboxRunRequest, SandboxRunResult } from '@agentix-e/operon-specs';

export interface SandboxSessionOptions extends SandboxGatewayOptions {
  gateway?: SandboxGateway;
}

export function createSandboxSession(options: SandboxSessionOptions = {}): {
  run(request: SandboxRunRequest): Promise<SandboxRunResult>;
} {
  const gateway = options.gateway ?? createSandboxGateway(options);
  return Object.freeze({
    async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
      const result = await gateway.run(request);
      return Object.freeze({
        exitCode: result.exitCode,
        stdoutBytes: result.stdoutBytes,
        stderrBytes: result.stderrBytes,
        artifacts: result.artifacts,
        sbomDigest: result.sbomDigest,
        attestation: result.attestation,
        providerId: result.providerId,
        checks: result.checks,
        timings: result.timings,
      });
    },
  });
}
