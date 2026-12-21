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

import { inputError, isObject } from './internal.mjs';
import { parseBfclCallString } from './bfcl-call-string.mjs';
import { copyPyValue } from './py-runtime.mjs';
import { GorillaFileSystem } from './bfcl-exec-file-system.mjs';
import { MathAPI } from './bfcl-exec-math.mjs';
import { MessageAPI } from './bfcl-exec-message.mjs';
import { TicketAPI } from './bfcl-exec-ticket.mjs';
import { TradingBot } from './bfcl-exec-trading.mjs';
import { TravelAPI } from './bfcl-exec-travel.mjs';
import { TwitterAPI } from './bfcl-exec-twitter.mjs';
import { VehicleControlAPI } from './bfcl-exec-vehicle.mjs';

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export const BFCL_API_CLASSES = Object.freeze({
  GorillaFileSystem,
  MathAPI,
  MessageAPI,
  TicketAPI,
  TradingBot,
  TravelAPI,
  TwitterAPI,
  VehicleControlAPI,
});
export const BFCL_STATELESS_CLASSES = Object.freeze(['MathAPI']);

const BLOCKED_FUNCTIONS = new Set(['kill', 'exit', 'quit', 'remove', 'unlink', 'popen', 'Popen', 'run']);
const STATELESS = new Set(BFCL_STATELESS_CLASSES);

/** Upstream safety guard: the callee name before `(` and after the last `.`. */
function blockedFunctionName(source) {
  const beforeParen = source.includes('(') ? source.split('(')[0] : source;
  const parts = beforeParen.split('.');
  return parts.length > 1 ? parts[parts.length - 1] : parts[0];
}

function isBlockedCall(source) {
  return BLOCKED_FUNCTIONS.has(blockedFunctionName(source));
}

/** Public methods of an executor class, taken from its signature table. */
function methodsOf(instance) {
  return Object.keys(instance.constructor.signatures);
}

function validateSpec(spec) {
  if (!isObject(spec)) throw inputError('createBfclWorld needs a specification object');
  const { involvedClasses } = spec;
  if (!Array.isArray(involvedClasses) || involvedClasses.length === 0) {
    throw inputError('createBfclWorld needs a non-empty involvedClasses array');
  }
  for (const className of involvedClasses) {
    if (typeof className !== 'string' || !hasOwn(BFCL_API_CLASSES, className)) {
      throw inputError(`unknown BFCL API class ${String(className)}`);
    }
  }
  const initialConfig = spec.initialConfig === undefined ? {} : spec.initialConfig;
  if (!isObject(initialConfig)) throw inputError('createBfclWorld initialConfig must be an object');
  const longContext = spec.longContext === undefined ? false : spec.longContext;
  if (typeof longContext !== 'boolean') throw inputError('createBfclWorld longContext must be a boolean');
  return { involvedClasses, initialConfig, longContext };
}

/**
 * One isolated multi-turn world (the model side or the ground-truth side).
 * `execute` runs a list of Python call strings against persistent instances.
 */
export class BfclWorld {
  constructor(spec) {
    const { involvedClasses, initialConfig, longContext } = validateSpec(spec);
    this.longContext = longContext;
    this.involvedClasses = Object.freeze([...involvedClasses]);
    this.instances = {};
    this._methods = new Map();
    for (const className of involvedClasses) {
      if (hasOwn(this.instances, className)) continue;
      const instance = new BFCL_API_CLASSES[className]();
      if (!STATELESS.has(className)) {
        const scenario = hasOwn(initialConfig, className) ? copyPyValue(initialConfig[className]) : {};
        instance._loadScenario(scenario, longContext);
      }
      this.instances[className] = instance;
      for (const method of methodsOf(instance)) this._methods.set(method, instance);
    }
  }

  /** Execute one call string and return the upstream result string. */
  executeOne(text) {
    const source = String(text);
    if (isBlockedCall(source)) {
      return `Error during execution: Function call ${blockedFunctionName(source)} is not allowed.`;
    }
    let call;
    try {
      call = parseBfclCallString(source);
    } catch (error) {
      return `Error during execution: ${error.message}`;
    }
    const instance = this._methods.get(call.name);
    if (instance === undefined) {
      return `Error during execution: name '${call.name}' is not defined`;
    }
    return instance.invoke(call.name, call.positional, call.keywords);
  }

  /** Execute a list of call strings in order, returning one string each. */
  execute(callStrings) {
    if (!Array.isArray(callStrings)) throw inputError('BfclWorld.execute needs a call string array');
    return callStrings.map((text) => this.executeOne(text));
  }

  /** Public state of every involved instance, keyed by class name. */
  state() {
    const out = {};
    for (const [className, instance] of Object.entries(this.instances)) out[className] = instance.stateView();
    return out;
  }
}

/** Create one independent multi-turn world for an entry. */
export function createBfclWorld(spec) {
  return new BfclWorld(spec);
}
