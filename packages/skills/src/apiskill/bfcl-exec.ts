// BFCL v4 multi-turn reference-executor registry and per-entry world.
//
// Upstream `execute_multi_turn_func_call` keeps one Python instance per
// `(model_name, test_entry_id, class_name)` in module globals, loads the
// entry's `initial_config` with a deep copy and dispatches every call string
// to the public method of the involved class (blocked names and undefined
// functions still produce the same `Error during execution:` strings). A
// model world and a ground-truth world therefore evolve independently across
// turns, which is why each `BfclWorld` owns its own instances and why
// `initialConfig` is deep-copied per instance before `_loadScenario`.

import { inputError, isObject } from './internal.js';
import { parseBfclCallString } from './bfcl-call-string.js';
import { copyPyValue } from './py-runtime.js';
import type { BfclWorldServices } from './bfcl-exec-base.js';
import { GorillaFileSystem } from './bfcl-exec-file-system.js';
import { MathAPI } from './bfcl-exec-math.js';
import { MemoryAPI_kv } from './bfcl-exec-kv.js';
import { MemoryAPI_rec_sum } from './bfcl-exec-memory.js';
import { MemoryAPI_vector } from './bfcl-exec-vector.js';
import { MessageAPI } from './bfcl-exec-message.js';
import { TicketAPI } from './bfcl-exec-ticket.js';
import { TradingBot } from './bfcl-exec-trading.js';
import { TravelAPI } from './bfcl-exec-travel.js';
import { TwitterAPI } from './bfcl-exec-twitter.js';
import { VehicleControlAPI } from './bfcl-exec-vehicle.js';
import type { ParsedBfclCall } from '../types.js';

const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);

interface BfclApiClassInstance {
  _loadScenario?(scenario: unknown, longContext: boolean): void;
  invoke(
    name: string,
    positional?: readonly unknown[],
    keywords?: Readonly<Record<string, unknown>>,
  ): string | Promise<string>;
  _configureServices?(services: BfclWorldServices): void;
  stateView(): Record<string, unknown>;
}

interface BfclApiClassCtor {
  new (): BfclApiClassInstance;
  readonly signatures: Readonly<Record<string, unknown>>;
}

interface ValidatedSpec {
  involvedClasses: string[];
  initialConfig: Record<string, unknown>;
  longContext: boolean;
  services: BfclWorldServices;
}

export const BFCL_API_CLASSES: Readonly<Record<string, BfclApiClassCtor>> = Object.freeze({
  GorillaFileSystem,
  MathAPI,
  MemoryAPI_kv,
  MemoryAPI_rec_sum,
  MemoryAPI_vector,
  MessageAPI,
  TicketAPI,
  TradingBot,
  TravelAPI,
  TwitterAPI,
  VehicleControlAPI,
});
export const BFCL_STATELESS_CLASSES: readonly string[] = Object.freeze(['MathAPI']);

const BLOCKED_FUNCTIONS = new Set(['kill', 'exit', 'quit', 'remove', 'unlink', 'popen', 'Popen', 'run']);
const STATELESS = new Set(BFCL_STATELESS_CLASSES);

/** Upstream safety guard: the callee name before `(` and after the last `.`. */
function blockedFunctionName(source: string): string {
  const beforeParen = source.includes('(') ? source.split('(')[0]! : source;
  const parts = beforeParen.split('.');
  return parts.length > 1 ? parts[parts.length - 1]! : parts[0]!;
}

function isBlockedCall(source: string): boolean {
  return BLOCKED_FUNCTIONS.has(blockedFunctionName(source));
}

/** Public methods of an executor class, taken from its signature table. */
function methodsOf(ctor: BfclApiClassCtor): string[] {
  return Object.keys(ctor.signatures);
}

function validateSpec(spec: unknown): ValidatedSpec {
  if (!isObject(spec)) throw inputError('createBfclWorld needs a specification object');
  const rawClasses = spec.involvedClasses;
  if (!Array.isArray(rawClasses) || rawClasses.length === 0) {
    throw inputError('createBfclWorld needs a non-empty involvedClasses array');
  }
  const involvedClasses: string[] = [];
  const entries: unknown[] = rawClasses;
  for (const className of entries) {
    if (typeof className !== 'string' || !hasOwn(BFCL_API_CLASSES, className)) {
      throw inputError(`unknown BFCL API class ${String(className)}`);
    }
    involvedClasses.push(className);
  }
  const rawInitialConfig = spec.initialConfig === undefined ? {} : spec.initialConfig;
  if (!isObject(rawInitialConfig)) throw inputError('createBfclWorld initialConfig must be an object');
  const rawLongContext = spec.longContext === undefined ? false : spec.longContext;
  if (typeof rawLongContext !== 'boolean') throw inputError('createBfclWorld longContext must be a boolean');
  const rawServices = spec.services === undefined ? {} : spec.services;
  if (!isObject(rawServices)) throw inputError('createBfclWorld services must be an object');
  const rawEmbed = rawServices.embed;
  if (rawEmbed !== undefined && typeof rawEmbed !== 'function') {
    throw inputError('createBfclWorld services.embed must be a function');
  }
  const services: BfclWorldServices = {};
  if (typeof rawEmbed === 'function') {
    services.embed = rawEmbed as NonNullable<BfclWorldServices['embed']>;
  }
  return {
    involvedClasses,
    initialConfig: rawInitialConfig,
    longContext: rawLongContext,
    services,
  };
}

function loadScenario(instance: BfclApiClassInstance, scenario: unknown, longContext: boolean): void {
  instance._loadScenario!(scenario, longContext);
}

/**
 * One isolated multi-turn world (the model side or the ground-truth side).
 * `execute` runs a list of Python call strings against persistent instances.
 */
export class BfclWorld {
  longContext: boolean;
  involvedClasses: readonly string[];
  instances: Record<string, BfclApiClassInstance>;
  _methods: Map<string, BfclApiClassInstance>;

  constructor(spec: unknown) {
    const { involvedClasses, initialConfig, longContext, services } = validateSpec(spec);
    this.longContext = longContext;
    this.involvedClasses = Object.freeze([...involvedClasses]);
    this.instances = {};
    this._methods = new Map();
    for (const className of involvedClasses) {
      if (hasOwn(this.instances, className)) continue;
      const ctor = BFCL_API_CLASSES[className]!;
      const instance = new ctor();
      instance._configureServices?.(services);
      if (!STATELESS.has(className)) {
        const scenario = hasOwn(initialConfig, className) ? copyPyValue(initialConfig[className]) : {};
        loadScenario(instance, scenario, longContext);
      }
      this.instances[className] = instance;
      for (const method of methodsOf(ctor)) this._methods.set(method, instance);
    }
  }

  /**
   * Execute one call string and return the upstream result string. Classes
   * with asynchronous tools (`MemoryAPI_vector`) return a promise instead.
   */
  executeOne(text: unknown): string | Promise<string> {
    const source = String(text);
    if (isBlockedCall(source)) {
      return `Error during execution: Function call ${blockedFunctionName(source)} is not allowed.`;
    }
    let call: ParsedBfclCall;
    try {
      call = parseBfclCallString(source);
    } catch (error) {
      return `Error during execution: ${(error as { message: string }).message}`;
    }
    const instance = this._methods.get(call.name);
    if (instance === undefined) {
      return `Error during execution: name '${call.name}' is not defined`;
    }
    return instance.invoke(call.name, call.positional, call.keywords);
  }

  /** Execute a list of call strings in order (synchronous API classes only). */
  execute(callStrings: unknown): string[] {
    if (!Array.isArray(callStrings)) throw inputError('BfclWorld.execute needs a call string array');
    const results = (callStrings as unknown[]).map((text: unknown) => this.executeOne(text));
    for (const result of results) {
      if (typeof result !== 'string') {
        throw inputError('BfclWorld.execute cannot await an asynchronous API class; use executeAsync');
      }
    }
    return results as string[];
  }

  /**
   * Execute a list of call strings in order, awaiting asynchronous tools and
   * turning a rejected tool call into the upstream `Error during execution:`
   * result string.
   */
  async executeAsync(callStrings: unknown): Promise<string[]> {
    if (!Array.isArray(callStrings)) throw inputError('BfclWorld.executeAsync needs a call string array');
    const results: string[] = [];
    for (const text of callStrings as unknown[]) {
      try {
        results.push(await this.executeOne(text));
      } catch (error) {
        results.push(`Error during execution: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return results;
  }

  /** Public state of every involved instance, keyed by class name. */
  state(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [className, instance] of Object.entries(this.instances)) {
      out[className] = instance.stateView();
    }
    return out;
  }
}

/** Create one independent multi-turn world for an entry. */
export function createBfclWorld(spec: unknown): BfclWorld {
  return new BfclWorld(spec);
}
