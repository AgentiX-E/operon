// In-memory API-Bank environment (benchmark side only).
//
// Twelve upstream APIs (GetUserToken, GetToday, Calculator and the agenda,
// alarm and reminder CRUD families) are reimplemented over a deep clone of
// the pinned initial databases with the upstream response envelope
// (`{api_name, input, output, exception}`), exception texts, id allocation
// quirks and validation order preserved, so golden calls replay to the exact
// recorded responses and a model's calls face the same semantics.

import { ApiBankError, APIBANK_ERRORS } from './types.js';
import type {
  ApiBankAgendaRow, ApiBankAlarmRow, ApiBankApiResponse, ApiBankCallRecord,
  ApiBankEnv, ApiBankReminderRow, ApiBankState,
} from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const FIXED_TODAY = '2023-03-31';
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Validate `%Y-%m-%d %H:%M:%S`, throwing the upstream-style message. */
export function parseApiBankDateTime(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  const match = DATE_TIME.exec(text);
  if (match !== null) {
    const [, year, month, day, hour, minute, second] = match;
    const date = new Date(Date.UTC(
      Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second),
    ));
    if (date.getUTCFullYear() === Number(year) && date.getUTCMonth() === Number(month) - 1
      && date.getUTCDate() === Number(day) && date.getUTCHours() === Number(hour)
      && date.getUTCMinutes() === Number(minute) && date.getUTCSeconds() === Number(second)) {
      return text;
    }
  }
  throw new Error(`time data '${text}' does not match format '%Y-%m-%d %H:%M:%S'`);
}

const FORMULA_CHARS = '0123456789+-*/()';

/**
 * Evaluate an integer arithmetic formula with the upstream `Calculator`
 * rules: only digits, `+ - * / ( )` and spaces; balanced parentheses; at
 * least one operator; standard precedence; division by zero throws.
 */
export function evaluateApiBankFormula(formula: unknown): number {
  if (typeof formula !== 'string') throw new Error('invalid formula');
  const compact = formula.replace(/ /g, '');
  if (compact.length === 0) throw new Error('invalid formula');
  for (const ch of compact) {
    if (!FORMULA_CHARS.includes(ch)) throw new Error('invalid formula');
  }
  const parens = [...compact].reduce((sum, ch) => sum + (ch === '(' ? 1 : ch === ')' ? -1 : 0), 0);
  if (parens !== 0) throw new Error('invalid formula');
  const operators = [...compact].filter((ch) => '+-*/'.includes(ch)).length;
  if (operators === 0) throw new Error('invalid formula');
  if (operators + 1 === compact.length) throw new Error('invalid formula');

  let position = 0;
  const peek = (): string => compact.charAt(position);
  function parseNumber(): number {
    const start = position;
    while (position < compact.length && compact.charAt(position) >= '0' && compact.charAt(position) <= '9') {
      position += 1;
    }
    if (position === start) throw new Error('invalid formula');
    return Number(compact.slice(start, position));
  }
  function parseFactor(): number {
    if (peek() === '-') {
      position += 1;
      return -parseFactor();
    }
    if (peek() === '+') {
      position += 1;
      return parseFactor();
    }
    if (peek() === '(') {
      position += 1;
      const value = parseExpression();
      if (peek() !== ')') throw new Error('invalid formula');
      position += 1;
      return value;
    }
    return parseNumber();
  }
  function parseTerm(): number {
    let value = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const operator = peek();
      position += 1;
      const right = parseFactor();
      if (operator === '*') {
        value *= right;
      } else {
        if (right === 0) throw new Error('division by zero');
        value /= right;
      }
    }
    return value;
  }
  function parseExpression(): number {
    let value = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const operator = peek();
      position += 1;
      const right = parseTerm();
      value = operator === '+' ? value + right : value - right;
    }
    return value;
  }
  const result = parseExpression();
  if (position !== compact.length) throw new Error('invalid formula');
  return result;
}

function cloneState(state: ApiBankState): ApiBankState {
  return structuredClone(state);
}

/** Validate the four initial database shapes read from the pinned files. */
export function loadApiBankState(input: unknown): ApiBankState {
  if (!isRecord(input)) {
    throw new ApiBankError(APIBANK_ERRORS.DATASET, 'initial databases must be an object');
  }
  const pick = (key: string): Record<string, Record<string, unknown>> => {
    const value = input[key];
    if (!isRecord(value)) {
      throw new ApiBankError(APIBANK_ERRORS.DATASET, `initial database ${key} must be an object`);
    }
    for (const [id, row] of Object.entries(value)) {
      if (!isRecord(row)) {
        throw new ApiBankError(APIBANK_ERRORS.DATASET, `initial database ${key}.${id} must be an object`);
      }
    }
    return value as Record<string, Record<string, unknown>>;
  };
  return {
    account: pick('account') as ApiBankState['account'],
    agenda: pick('agenda') as unknown as ApiBankState['agenda'],
    alarm: pick('alarm') as unknown as ApiBankState['alarm'],
    reminder: pick('reminder') as unknown as ApiBankState['reminder'],
  };
}

const INPUT_PARAMETERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  GetUserToken: ['username', 'password'],
  GetToday: [],
  Calculator: ['formula'],
  AddAgenda: ['token', 'content', 'time', 'location'],
  QueryAgenda: ['token', 'content', 'time', 'location'],
  DeleteAgenda: ['token', 'content', 'time', 'location'],
  AddAlarm: ['token', 'time'],
  QueryAlarm: ['token', 'time'],
  DeleteAlarm: ['token', 'time'],
  AddReminder: ['token', 'content', 'time'],
  QueryReminder: ['token', 'content', 'time'],
  DeleteReminder: ['token', 'content', 'time'],
});

/** The API names implemented by the slice environment (tool-facing). */
export const APIBANK_SLICE_API_NAMES: readonly string[] = Object.freeze(Object.keys(INPUT_PARAMETERS));

function ok(name: string, input: Record<string, unknown> | null, output: unknown): ApiBankApiResponse {
  return Object.freeze({ api_name: name, input, output, exception: null });
}

function err(name: string, input: Record<string, unknown> | null, exception: string): ApiBankApiResponse {
  return Object.freeze({ api_name: name, input, output: null, exception });
}

function usernameForToken(state: ApiBankState, token: string): string {
  for (const [username, row] of Object.entries(state.account)) {
    if (row.token === token) return username;
  }
  throw new Error('The token is invalid.');
}

function throwIf(condition: boolean, message: string): void {
  if (condition) throw new Error(message);
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string') throw new Error(`invalid parameter type. parameter: ${key}`);
  return value;
}

function callUnchecked(state: ApiBankState, name: string, params: Record<string, unknown>): ApiBankApiResponse {
  const declared = INPUT_PARAMETERS[name];
  if (declared === undefined) return err(name, params, 'invalid tool name.');
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    if (!declared.includes(key)) return err(name, params, `invalid parameter name. parameter: ${key}`);
  }
  for (const key of declared) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) {
      return err(name, params, `missing parameter: ${key}`);
    }
    input[key] = params[key];
  }
  try {
    switch (name) {
      case 'GetToday':
        return ok('GetToday', null, FIXED_TODAY);
      case 'Calculator': {
        const formula = requireString(params, 'formula');
        return ok(name, input, evaluateApiBankFormula(formula));
      }
      case 'GetUserToken': {
        const username = requireString(params, 'username');
        const password = requireString(params, 'password');
        const row = state.account[username];
        throwIf(row === undefined, 'The username does not exist.');
        throwIf(row!.password !== password, 'The password is incorrect.');
        return ok(name, input, { token: row!.token });
      }
      case 'AddAgenda': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const content = requireString(params, 'content');
        const location = requireString(params, 'location');
        const token = requireString(params, 'token');
        throwIf(content.trim() === '', 'Content should not be null');
        const username = usernameForToken(state, token);
        const id = Object.keys(state.agenda).length + 1;
        (state.agenda as Record<string, ApiBankAgendaRow>)[String(id)] = { username, content, time, location };
        return ok(name, input, 'success');
      }
      case 'QueryAgenda': {
        const content = requireString(params, 'content');
        const time = requireString(params, 'time');
        requireString(params, 'location');
        const token = requireString(params, 'token');
        if (time) parseApiBankDateTime(time);
        const username = usernameForToken(state, token);
        for (const row of Object.values(state.agenda)) {
          if (row.username === username && (row.content === content || row.time === time)) {
            return ok(name, input, row);
          }
        }
        throwIf(content !== '', `You have no agenda about ${content}`);
        return ok(name, input, null);
      }
      case 'DeleteAgenda': {
        const content = requireString(params, 'content');
        const time = requireString(params, 'time');
        requireString(params, 'location');
        const token = requireString(params, 'token');
        if (time) parseApiBankDateTime(time);
        const username = usernameForToken(state, token);
        let deleted = false;
        for (const [key, row] of Object.entries(state.agenda)) {
          if (row.username === username && (row.content === content || row.time === time)) {
            delete (state.agenda as Record<string, ApiBankAgendaRow>)[key];
            deleted = true;
            break;
          }
        }
        if (!deleted) {
          throwIf(content !== '', `You have no meeting about ${content}`);
          throwIf(time !== '', `You have no meeting at time : ${time}`);
        }
        return ok(name, input, 'success');
      }
      case 'AddAlarm': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const token = requireString(params, 'token');
        const username = usernameForToken(state, token);
        const id = Object.keys(state.alarm).length + 1;
        (state.alarm as Record<string, ApiBankAlarmRow>)[String(id)] = { username, time };
        return ok(name, input, 'success');
      }
      case 'QueryAlarm': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const token = requireString(params, 'token');
        const username = usernameForToken(state, token);
        for (const row of Object.values(state.alarm)) {
          if (row.username === username && row.time === time) return ok(name, input, row);
        }
        throw new Error(`You have no alarm clock at time : ${time}`);
      }
      case 'DeleteAlarm': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const token = requireString(params, 'token');
        const username = usernameForToken(state, token);
        let deleted = false;
        for (const [key, row] of Object.entries(state.alarm)) {
          if (row.username === username && row.time === time) {
            delete (state.alarm as Record<string, ApiBankAlarmRow>)[key];
            deleted = true;
            break;
          }
        }
        if (!deleted) throw new Error(`You have no alarm clock at time : ${time}`);
        return ok(name, input, 'success');
      }
      case 'AddReminder': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const content = requireString(params, 'content');
        const token = requireString(params, 'token');
        throwIf(content.trim() === '', 'Content should not be null');
        const username = usernameForToken(state, token);
        const ids = Object.keys(state.reminder).map((key) => Number(key));
        const id = ids.length === 0 ? 0 : Math.max(...ids) + 1;
        (state.reminder as Record<string, ApiBankReminderRow>)[String(id)] = { username, content, time };
        return ok(name, input, 'success');
      }
      case 'QueryReminder': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const content = requireString(params, 'content');
        const token = requireString(params, 'token');
        throwIf(content.trim() === '', 'Content should not be null');
        const username = usernameForToken(state, token);
        for (const row of Object.values(state.reminder)) {
          if (row.username === username && (row.content === content || row.time === time)) {
            return ok(name, input, row);
          }
        }
        throw new Error(`You have no reminder about ${content} or at time : ${time}`);
      }
      case 'DeleteReminder': {
        const time = parseApiBankDateTime(requireString(params, 'time'));
        const content = requireString(params, 'content');
        const token = requireString(params, 'token');
        throwIf(content.trim() === '', 'Content should not be null');
        const username = usernameForToken(state, token);
        let deleted = false;
        for (const [key, row] of Object.entries(state.reminder)) {
          if (row.username === username && (row.content === content || row.time === time)) {
            delete (state.reminder as Record<string, ApiBankReminderRow>)[key];
            deleted = true;
            break;
          }
        }
        if (!deleted) throw new Error(`You have no reminder about ${content} or at time : ${time}`);
        return ok(name, input, 'success');
      }
      default:
        return err(name, params, 'invalid tool name.');
    }
  } catch (error) {
    return err(name, input, (error as Error).message);
  }
}

/** Create a fresh environment over a deep clone of the initial databases. */
export function createApiBankEnv(initial: ApiBankState): ApiBankEnv {
  const state = cloneState(initial);
  const log: ApiBankCallRecord[] = [];
  return {
    call(name, params) {
      const response = callUnchecked(state, name, params);
      log.push(Object.freeze({ apiName: name, params: Object.freeze({ ...params }), response }));
      return response;
    },
    calls() {
      return Object.freeze([...log]);
    },
    snapshot() {
      return cloneState(state);
    },
  };
}
