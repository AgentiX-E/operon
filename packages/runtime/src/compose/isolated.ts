// Projection from a compiled workflow `run` task to the specs sandbox port.
//
// The eleven-field SandboxRunRequest carries an argv command; a `shell` run
// form already is one, so the default executor derives a deterministic opId
// from the task identity and submits that argv unchanged. Container and script
// forms name an image or a content-addressed source the closed request cannot
// express, so the default adapter refuses them with a named code and a host
// that runs such backends registers its own executor under `isolated` or
// `isolated:<task name>`.

import type { SandboxProvider } from '@agentix-e/operon-specs';
import { hash } from '../workflow/hash.js';
import type { GlobalFunction } from '../workflow/types.js';
import { ComposeError, COMPOSE_ERRORS } from './errors.js';

const refusedForm = (form: string): ComposeError => new ComposeError(
  COMPOSE_ERRORS.E_COMPOSE_ISOLATED_FORM,
  `the default isolated executor runs shell forms; supply an isolated executor for run.${form}`,
  { form },
);

/**
 * Build the workflow isolated executor that runs shell tasks through the
 * specs sandbox port. The returned value is a plain function registry entry.
 */
export function createIsolatedExecutor(sandbox: SandboxProvider): GlobalFunction {
  return async (args) => {
    const form = args.form as Record<string, unknown>;
    for (const kind of ['container', 'script'] as const) {
      if (form[kind] !== undefined) throw refusedForm(kind);
    }
    const command = [...(form.shell as { command: string[] }).command];
    const name = args.name as string | null;
    const result = await sandbox.run({
      opId: `isolated:${hash({ name, form, input: args.input }).slice(0, 32)}`,
      command,
    });
    return {
      exitCode: result.exitCode,
      stdout: Buffer.from(result.stdoutBytes).toString('utf8'),
      stderr: Buffer.from(result.stderrBytes).toString('utf8'),
      artifacts: result.artifacts ?? [],
      sbomDigest: result.sbomDigest ?? '',
      attestation: result.attestation ?? '',
      providerId: result.providerId ?? '',
      checks: result.checks ?? null,
    };
  };
}
