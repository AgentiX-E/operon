// Parser for the Python call strings used by BFCL v4 multi-turn data.
//
// Ground-truth entries are Python expression strings such as
// `cd(folder='document')`, `post_tweet('hi', tags=['#a'])` or
// `edit_ticket(ticket_id=1, updates={'priority': 2})`. The upstream checker
// evaluates them with Python `eval()`; this module parses the same literal
// grammar (strings, numbers, True/False/None, lists, tuples, dicts and
// positional/keyword arguments) into `{ name, positional, keywords }` without
// evaluating arbitrary code.

import { PyFloat } from './py-runtime.js';
import { inputError } from './internal.js';
import type { ParsedBfclCall } from '../types.js';

class Scanner {
  text: string;
  at: number;

  constructor(text: string) {
    this.text = text;
    this.at = 0;
  }

  skipSpace(): void {
    while (this.at < this.text.length && /\s/.test(this.text[this.at]!)) this.at += 1;
  }

  peek(): string | undefined {
    return this.text[this.at];
  }

  expect(char: string): void {
    if (this.text[this.at] !== char) {
      throw inputError(`expected '${char}' at offset ${this.at} in BFCL call string`);
    }
    this.at += 1;
  }

  parseString(): string {
    const quote = this.text.charAt(this.at);
    this.at += 1;
    let out = '';
    while (this.at < this.text.length) {
      const ch = this.text.charAt(this.at);
      if (ch === quote) {
        this.at += 1;
        return out;
      }
      if (ch !== '\\') {
        out += ch;
        this.at += 1;
        continue;
      }
      this.at += 1;
      const esc = this.text.charAt(this.at);
      if (esc === 'n') out += '\n';
      else if (esc === 't') out += '\t';
      else if (esc === 'r') out += '\r';
      else if (esc === '\\') out += '\\';
      else if (esc === "'") out += "'";
      else if (esc === '"') out += '"';
      else if (esc === 'x') {
        out += String.fromCharCode(Number.parseInt(this.text.slice(this.at + 1, this.at + 3), 16));
        this.at += 2;
      } else if (esc === 'u') {
        out += String.fromCharCode(Number.parseInt(this.text.slice(this.at + 1, this.at + 5), 16));
        this.at += 4;
      } else out += esc;
      this.at += 1;
    }
    throw inputError('unterminated string in BFCL call string');
  }

  parseNumber(): number | PyFloat {
    const match = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.text.slice(this.at));
    if (match === null) throw inputError(`invalid number at offset ${this.at} in BFCL call string`);
    this.at += match[0].length;
    return /[.eE]/.test(match[0]) ? new PyFloat(Number(match[0])) : Number(match[0]);
  }

  parseValue(): unknown {
    this.skipSpace();
    const ch = this.peek();
    if (ch === "'" || ch === '"') return this.parseString();
    if (ch === '[') return this.parseSequence(']');
    if (ch === '(') return this.parseSequence(')');
    if (ch === '{') return this.parseDict();
    if (ch === '-' || ch === '+' || (ch !== undefined && ch >= '0' && ch <= '9')) {
      return this.parseNumber();
    }
    for (const [literal, value] of [['True', true], ['False', false], ['None', null]] as const) {
      if (this.text.startsWith(literal, this.at)
        && !/[A-Za-z0-9_]/.test(this.text[this.at + literal.length] ?? '')) {
        this.at += literal.length;
        return value;
      }
    }
    throw inputError(`invalid literal at offset ${this.at} in BFCL call string`);
  }

  parseSequence(close: string): unknown[] {
    this.at += 1;
    const items: unknown[] = [];
    this.skipSpace();
    if (this.peek() === close) {
      this.at += 1;
      return items;
    }
    for (;;) {
      items.push(this.parseValue());
      this.skipSpace();
      if (this.peek() === ',') {
        this.at += 1;
        this.skipSpace();
        if (this.peek() === close) {
          this.at += 1;
          return items;
        }
        continue;
      }
      this.expect(close);
      return items;
    }
  }

  parseDict(): Record<string, unknown> {
    this.at += 1;
    const dict: Record<string, unknown> = {};
    this.skipSpace();
    if (this.peek() === '}') {
      this.at += 1;
      return dict;
    }
    for (;;) {
      const key = this.parseValue();
      this.skipSpace();
      this.expect(':');
      const value = this.parseValue();
      dict[typeof key === 'string' ? key : String(key)] = value;
      this.skipSpace();
      if (this.peek() === ',') {
        this.at += 1;
        this.skipSpace();
        if (this.peek() === '}') {
          this.at += 1;
          return dict;
        }
        continue;
      }
      this.expect('}');
      return dict;
    }
  }
}

/**
 * Parse one Python call string into `{ name, positional, keywords }`.
 * Numbers with a decimal point or exponent become `PyFloat` values.
 */
export function parseBfclCallString(text: unknown): ParsedBfclCall {
  if (typeof text !== 'string' || text.trim() === '') {
    throw inputError('parseBfclCallString needs a non-empty string');
  }
  const scanner = new Scanner(text);
  scanner.skipSpace();
  const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(scanner.at));
  if (nameMatch === null) throw inputError(`invalid BFCL call name at offset ${scanner.at}`);
  const name = nameMatch[0]!;
  scanner.at += name.length;
  scanner.skipSpace();
  scanner.expect('(');
  const positional: unknown[] = [];
  const keywords: Record<string, unknown> = {};
  let seenKeyword = false;
  scanner.skipSpace();
  if (scanner.peek() === ')') {
    scanner.at += 1;
  } else {
    for (;;) {
      scanner.skipSpace();
      const keyMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/.exec(text.slice(scanner.at));
      if (keyMatch !== null) {
        const key = keyMatch[1]!;
        if (Object.prototype.hasOwnProperty.call(keywords, key)) {
          throw inputError(`keyword argument repeated: ${key}`);
        }
        seenKeyword = true;
        scanner.at += keyMatch[0].length;
        keywords[key] = scanner.parseValue();
      } else {
        if (seenKeyword) {
          throw inputError('positional argument follows keyword argument in BFCL call string');
        }
        positional.push(scanner.parseValue());
      }
      scanner.skipSpace();
      if (scanner.peek() === ',') {
        scanner.at += 1;
        scanner.skipSpace();
        if (scanner.peek() === ')') {
          scanner.at += 1;
          break;
        }
        continue;
      }
      scanner.expect(')');
      break;
    }
  }
  scanner.skipSpace();
  if (scanner.at !== text.length) throw inputError('trailing content in BFCL call string');
  return { name, positional, keywords };
}
