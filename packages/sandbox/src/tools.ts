// Host-controlled registry for built-in sandbox tools.
//
// A toolkit is created once at startup from host configuration. Both built-in
// tools are registered by default and can be turned off per tool with
// `false` or `{ enabled: false }`; the resulting set is immutable, mirroring
// the startup-only provider registry. `describe()` yields provider-neutral
// function descriptors for agent and skill hosts and `execute()` wraps every
// call in a frozen result so one failing tool never aborts a loop.

import { SandboxError } from './errors.js';
import { API_CLIENT_TOOL_NAME, createApiClientTool } from './api-client.js';
import { WEB_SEARCH_TOOL_NAME, createWebSearchTool } from './web-search.js';
import {
  SANDBOX_TOOL_ERRORS, SANDBOX_TOOL_NAMES, TOOL_SERVICES_DEFAULTS,
  assertOptionsObject, deepFreeze, isPlainRecord,
} from './tool-types.js';
import type {
  SandboxTool, SandboxToolContext, SandboxToolDescriptor, SandboxToolName,
  SandboxToolResult, ToolServices,
} from './tool-types.js';
import type { EgressFetcher } from './egress-fetch.js';

export const SANDBOX_TOOLKIT_DEFAULTS = Object.freeze({
  registerWebSearch: true,
  registerApiClient: true,
});

export interface SandboxToolkitOptions {
  readonly fetch?: EgressFetcher;
  readonly services?: Partial<Omit<ToolServices, 'fetch'>>;
  readonly webSearch?: unknown;
  readonly apiClient?: unknown;
}

export interface SandboxToolkit {
  readonly names: readonly string[];
  list(): readonly string[];
  isRegistered(name: string): boolean;
  describe(): readonly SandboxToolDescriptor[];
  get(name: string): SandboxTool;
  execute(name: string, input: unknown, context?: SandboxToolContext): Promise<SandboxToolResult>;
}

const KITCHEN_OPTIONS = ['fetch', 'services', 'webSearch', 'apiClient'] as const;
const SERVICE_OPTIONS = ['now', 'sleep', 'random'] as const;

function isDisabled(value: unknown): boolean {
  if (value === false) return true;
  if (isPlainRecord(value) && value.enabled === false) return true;
  return false;
}

function buildServices(raw: SandboxToolkitOptions): ToolServices {
  const base: ToolServices = {
    ...(raw.fetch === undefined ? {} : { fetch: raw.fetch }),
    now: TOOL_SERVICES_DEFAULTS.now,
    sleep: TOOL_SERVICES_DEFAULTS.sleep,
    random: TOOL_SERVICES_DEFAULTS.random,
  };
  if (raw.services === undefined) return base;
  const overrides = assertOptionsObject(raw.services, SERVICE_OPTIONS, 'toolkit.services');
  const services: Record<string, unknown> = { ...base };
  for (const key of SERVICE_OPTIONS) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (typeof value !== 'function') throw new SandboxError(SANDBOX_TOOL_ERRORS.CONFIG, `toolkit.services.${key} must be a function`);
    services[key] = value;
  }
  return services as unknown as ToolServices;
}

function descriptorOf(tool: SandboxTool): SandboxToolDescriptor {
  return deepFreeze({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  });
}

export function createSandboxToolkit(rawOptions: unknown = {}): SandboxToolkit {
  const options = assertOptionsObject(rawOptions, KITCHEN_OPTIONS, 'toolkit');
  const services = buildServices(options as SandboxToolkitOptions);
  const tools = new Map<string, SandboxTool>();

  if (!isDisabled(options.webSearch)) {
    const raw = options.webSearch === undefined || options.webSearch === true ? {} : options.webSearch;
    const tool = createWebSearchTool(raw, services);
    tools.set(tool.name, tool);
  }
  if (!isDisabled(options.apiClient)) {
    const raw = options.apiClient === undefined || options.apiClient === true ? {} : options.apiClient;
    const tool = createApiClientTool(raw, services);
    tools.set(tool.name, tool);
  }

  const names = Object.freeze([...tools.keys()].sort());
  const descriptors = Object.freeze(names.map((name) => descriptorOf(tools.get(name) as SandboxTool)));

  function getTool(name: unknown): SandboxTool {
    if (typeof name !== 'string' || !tools.has(name)) {
      throw new SandboxError(SANDBOX_TOOL_ERRORS.UNKNOWN, `unknown sandbox tool ${String(name)}`, {
        tool: typeof name === 'string' ? name : null,
        available: names,
      });
    }
    return tools.get(name) as SandboxTool;
  }

  return Object.freeze({
    names,
    list(): readonly string[] {
      return names;
    },
    isRegistered(name: string): boolean {
      return typeof name === 'string' && tools.has(name);
    },
    describe(): readonly SandboxToolDescriptor[] {
      return descriptors;
    },
    get(name: string): SandboxTool {
      return getTool(name);
    },
    async execute(name: string, input: unknown, context: SandboxToolContext = {}): Promise<SandboxToolResult> {
      const startedAt = services.now();
      const finish = (output: Readonly<Record<string, unknown>> | null, error: SandboxToolResult['error']): SandboxToolResult => {
        const elapsed = services.now() - startedAt;
        return Object.freeze({
          ok: error === null,
          name: typeof name === 'string' ? name : String(name),
          output: output === null ? null : deepFreeze(output),
          error: error === null ? null : deepFreeze(error),
          durationMs: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
        });
      };
      let tool: SandboxTool;
      try {
        tool = getTool(name);
      } catch (error) {
        const sandboxError = error as SandboxError;
        return finish(null, {
          code: sandboxError.code, message: sandboxError.message,
          details: sandboxError.details,
        });
      }
      try {
        const output = await tool.execute(input, isPlainRecord(context) ? context : {});
        return finish(output, null);
      } catch (error) {
        if (error instanceof SandboxError) {
          return finish(null, {
            code: error.code, message: error.message,
            details: error.details,
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        return finish(null, {
          code: SANDBOX_TOOL_ERRORS.EXECUTION,
          message: `sandbox tool ${tool.name} failed: ${message}`,
          details: {},
        });
      }
    },
  });
}

export { SANDBOX_TOOL_NAMES, API_CLIENT_TOOL_NAME, WEB_SEARCH_TOOL_NAME };
export type { SandboxToolName };
