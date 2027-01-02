// Host-side code check for the Skill2Skills validator. JavaScript is compiled
// with `node:vm` Script and never executed, and JSON is parsed with
// JSON.parse; a checked source can therefore never run its side effects.

import { Script } from 'node:vm';

export interface VmCodeCheckResult {
  readonly syntax: 'valid' | 'invalid' | 'unchecked';
  readonly message?: string;
}

export interface VmCodeCheck {
  check(source: string, language: 'js' | 'json'): VmCodeCheckResult;
}

/** Compile JavaScript or parse JSON without running either source. */
export function createVmCodeCheck(): VmCodeCheck {
  return Object.freeze({
    check(source: string, language: 'js' | 'json'): VmCodeCheckResult {
      if (typeof source !== 'string') {
        return Object.freeze({ syntax: 'invalid', message: 'source must be a string' });
      }
      if (language !== 'js' && language !== 'json') {
        return Object.freeze({ syntax: 'unchecked' });
      }
      try {
        if (language === 'json') JSON.parse(source);
        else new Script(source, { filename: 'skill-source.js' });
        return Object.freeze({ syntax: 'valid' });
      } catch (error) {
        return Object.freeze({ syntax: 'invalid', message: String(error) });
      }
    },
  });
}
