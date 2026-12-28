// Workflow schedule helpers for Open Workflow documents.
//
// Workflow-level `schedule` describes when a new instance is created; it does
// not change how a single run executes. This module validates CRON expressions,
// computes the next trigger time for `every`/`after`/`cron` schedules, and
// projects triggering events into the input array expected by `schedule.on`
// workflows. Times are evaluated in UTC so schedules are portable across hosts.

import { readEventValue } from './ows-events.js';
import type { OwsEvent } from './ows-events.js';
import type { OwsSchedule } from './ows.js';

interface CronSpec {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly daysRestricted: boolean;
  readonly weekdaysRestricted: boolean;
}

const CRON_STEP_LIMIT = 400 * 86_400_000;

function parseCronField(raw: string, min: number, max: number, map?: (value: number) => number): Set<number> | null {
  const values = new Set<number>();
  for (const token of raw.split(',')) {
    if (token === '') return null;
    const [range, stepText, extra] = token.split('/');
    if (extra !== undefined || range === undefined || range === '') return null;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return null;
      step = Number(stepText);
      if (step <= 0) return null;
    }
    let start: number;
    let end: number;
    if (range === '*') {
      start = min;
      end = max;
    } else {
      const bounds = range.split('-');
      if (bounds.length > 2) return null;
      const startText = bounds[0]!;
      const endText = bounds.length === 2 ? bounds[1]! : startText;
      if (!/^\d+$/.test(startText) || !/^\d+$/.test(endText)) return null;
      start = Number(startText);
      end = Number(endText);
      if (end < start) return null;
    }
    if (start < min || end > max) return null;
    for (let value = start; value <= end; value += step) {
      values.add(map === undefined ? value : map(value));
    }
  }
  return values;
}

function parseCron(expression: string): CronSpec | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const days = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const weekdays = parseCronField(fields[4]!, 0, 7, (value) => (value === 7 ? 0 : value));
  if (minutes === null || hours === null || days === null || months === null || weekdays === null) return null;
  return {
    minutes, hours, days, months, weekdays,
    daysRestricted: fields[2] !== '*',
    weekdaysRestricted: fields[4] !== '*',
  };
}

/** Whether a five-field CRON expression is syntactically valid (UTC, numeric). */
export function isValidCronExpression(expression: string): boolean {
  return parseCron(expression) !== null;
}

function cronMatches(spec: CronSpec, at: Date): boolean {
  if (!spec.minutes.has(at.getUTCMinutes())) return false;
  if (!spec.hours.has(at.getUTCHours())) return false;
  if (!spec.months.has(at.getUTCMonth() + 1)) return false;
  const dayMatches = spec.days.has(at.getUTCDate());
  const weekdayMatches = spec.weekdays.has(at.getUTCDay());
  if (spec.daysRestricted && spec.weekdaysRestricted) return dayMatches || weekdayMatches;
  if (spec.daysRestricted) return dayMatches;
  if (spec.weekdaysRestricted) return weekdayMatches;
  return true;
}

/** Next UTC minute strictly after `from` that matches the CRON expression, or `null` within 400 days. */
export function nextCronTime(expression: string, from: Date): Date | null {
  const spec = parseCron(expression);
  if (spec === null) return null;
  const limit = from.getTime() + CRON_STEP_LIMIT;
  let cursor = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000;
  while (cursor <= limit) {
    const candidate = new Date(cursor);
    if (cronMatches(spec, candidate)) return candidate;
    cursor += 60_000;
  }
  return null;
}

export interface OwsScheduleCursor {
  /** Reference instant, usually "now". */
  readonly from: Date;
  /** Completion instant of the previous run; required by `after` schedules. */
  readonly completedAt?: Date;
}

/**
 * Next trigger time for a workflow schedule, or `null` when the trigger is
 * event-driven (`on`) or cannot be computed (`after` without a completion).
 */
export function nextScheduledRunAt(schedule: OwsSchedule, cursor: OwsScheduleCursor): Date | null {
  switch (schedule.kind) {
    case 'every': return new Date(cursor.from.getTime() + schedule.durationMs);
    case 'after': return cursor.completedAt === undefined ? null : new Date(cursor.completedAt.getTime() + schedule.durationMs);
    case 'cron': return nextCronTime(schedule.expression, cursor.from);
    case 'on': return null;
  }
}

/**
 * Project the events that triggered an `on` schedule into the workflow input
 * array, applying the schedule's `read` mode to each event.
 */
export function scheduledWorkflowInput(schedule: OwsSchedule | null, events: readonly OwsEvent[]): unknown[] {
  if (schedule === null || schedule.kind !== 'on') return [];
  return events.map((event) => readEventValue(event, schedule.read));
}
