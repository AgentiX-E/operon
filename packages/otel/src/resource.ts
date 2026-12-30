// Resource attributes: the OpenTelemetry Resource view of host tags.

import { validateTelemetryTags } from '@agentix-e/operon-specs';
import type { TelemetryAttributes } from '@agentix-e/operon-specs';

export const OTEL_ADAPTER_SCHEMA = 'operon.otel.adapter/1' as const;
export const OTEL_ADAPTER_VERSION = '0.1.0' as const;
export const OTEL_SCOPE_NAME = '@agentix-e/operon-otel' as const;

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function serviceField(value: unknown, name: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  if (value.length > maxChars) {
    throw new TypeError(`${name} must be at most ${maxChars} characters`);
  }
  if (CONTROL_CHARACTER.test(value)) {
    throw new TypeError(`${name} must not contain control characters`);
  }
  return value;
}

export interface OTelResourceInput {
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly hostTags?: Readonly<Record<string, string>>;
}

/**
 * Build the resource attribute bag. Static host tags become `operon.host.*`
 * keys; they are validated by the same closed tag policy as the contract.
 */
export function createOtelResourceAttributes(input: OTelResourceInput): TelemetryAttributes {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('resource input must be an object');
  }
  const serviceName = serviceField(input.serviceName, 'serviceName', 128);
  const serviceVersion = serviceField(input.serviceVersion, 'serviceVersion', 64);
  const attributes: Record<string, string> = {
    'service.name': serviceName,
    'service.version': serviceVersion,
    'operon.otel.adapter': OTEL_ADAPTER_SCHEMA,
  };
  if (input.hostTags !== undefined) {
    const tags = validateTelemetryTags(input.hostTags);
    if (!tags.ok) throw new TypeError(`hostTags invalid: ${tags.reason}`);
    for (const [key, value] of Object.entries(tags.tags)) {
      attributes[`operon.host.${key}`] = value as string;
    }
  }
  return Object.freeze(attributes);
}
