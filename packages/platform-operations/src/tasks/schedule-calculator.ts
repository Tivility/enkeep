import { CronExpressionParser } from 'cron-parser';
import { ValidationError } from '../errors/index.js';
import type {
  TaskScheduleType,
  TaskScheduleMisfirePolicy,
  TaskScheduleOverlapPolicy,
} from '../types/task.js';
import {
  TASK_SCHEDULE_TYPES,
  TASK_SCHEDULE_MISFIRE_POLICIES,
  TASK_SCHEDULE_OVERLAP_POLICIES,
  validateCanonicalDueDate,
} from '../types/task.js';

export const MIN_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 31_536_000; // 1 year

/**
 * Validates schedule type strictly ('once', 'cron', 'interval').
 */
export function validateScheduleType(type: unknown): TaskScheduleType {
  if (type === undefined || type === null) {
    return 'once';
  }
  if (typeof type !== 'string' || !TASK_SCHEDULE_TYPES.includes(type as TaskScheduleType)) {
    throw new ValidationError(`Invalid schedule type: "${String(type)}". Expected "once", "cron", or "interval".`);
  }
  return type as TaskScheduleType;
}

/**
 * Validates 5-field cron expression in UTC, requiring minimum recurrence interval of 60 seconds.
 */
export function validateCronExpression(cron: unknown): string {
  if (typeof cron !== 'string' || !cron.trim()) {
    throw new ValidationError('Cron expression is required and must be a non-empty string.');
  }

  const trimmed = cron.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new ValidationError(
      `Cron expression must have exactly 5 fields (minute, hour, day-of-month, month, day-of-week). Found ${fields.length} fields.`
    );
  }

  try {
    const parser = CronExpressionParser.parse(trimmed, {
      currentDate: new Date('2026-01-01T00:00:00.000Z'),
      tz: 'UTC',
    });
    const t1 = parser.next().getTime();
    const t2 = parser.next().getTime();
    if (t2 - t1 < MIN_INTERVAL_SECONDS * 1000) {
      throw new ValidationError(
        `Cron expression interval cannot be less than ${MIN_INTERVAL_SECONDS} seconds.`
      );
    }
  } catch (err: unknown) {
    if (err instanceof ValidationError) {
      throw err;
    }
    throw new ValidationError(`Invalid cron expression "${trimmed}": ${(err as Error).message}`);
  }

  return trimmed;
}

/**
 * Validates interval in seconds (min 60, max 31,536,000).
 */
export function validateIntervalSeconds(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds)) {
    throw new ValidationError('Interval seconds must be a safe integer.');
  }
  if (seconds < MIN_INTERVAL_SECONDS) {
    throw new ValidationError(`Interval seconds must be at least ${MIN_INTERVAL_SECONDS} seconds.`);
  }
  if (seconds > MAX_INTERVAL_SECONDS) {
    throw new ValidationError(`Interval seconds cannot exceed ${MAX_INTERVAL_SECONDS} seconds (1 year).`);
  }
  return seconds;
}

/**
 * Validates misfire policy ('coalesce', 'skip').
 */
export function validateMisfirePolicy(policy: unknown): TaskScheduleMisfirePolicy {
  if (policy === undefined || policy === null) {
    return 'coalesce';
  }
  if (typeof policy !== 'string' || !TASK_SCHEDULE_MISFIRE_POLICIES.includes(policy as TaskScheduleMisfirePolicy)) {
    throw new ValidationError(`Invalid misfire policy: "${String(policy)}". Expected "coalesce" or "skip".`);
  }
  return policy as TaskScheduleMisfirePolicy;
}

/**
 * Validates overlap policy ('skip').
 */
export function validateOverlapPolicy(policy: unknown): TaskScheduleOverlapPolicy {
  if (policy === undefined || policy === null) {
    return 'skip';
  }
  if (typeof policy !== 'string' || !TASK_SCHEDULE_OVERLAP_POLICIES.includes(policy as TaskScheduleOverlapPolicy)) {
    throw new ValidationError(`Invalid overlap policy: "${String(policy)}". Expected "skip".`);
  }
  return policy as TaskScheduleOverlapPolicy;
}

/**
 * Validates IANA timezone string using Intl.DateTimeFormat.
 * Defaults to 'UTC' if undefined, null, or empty string.
 */
export function validateTimezone(tz: unknown): string {
  if (tz === undefined || tz === null || tz === '') {
    return 'UTC';
  }
  if (typeof tz !== 'string') {
    throw new ValidationError(`Invalid timezone "${String(tz)}". Must be a valid IANA timezone identifier.`);
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw new ValidationError(`Invalid timezone "${String(tz)}". Must be a valid IANA timezone identifier.`);
  }
  return tz;
}

export interface ScheduleCalculationParams {
  scheduleType: TaskScheduleType;
  cronExpression?: string | null;
  intervalSeconds?: number | null;
  dueDate?: string | null;
  lastRunAt?: string | null;
  scheduledFor?: string | null;
  pausedAt?: string | null;
  enabled?: boolean;
  timezone?: string | null;
}

export interface RollingDayStepCron {
  readonly minute: number;
  readonly hour: number;
  readonly stepDays: number;
}

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const zonedDtfCache = new Map<string, Intl.DateTimeFormat>();

/**
 * Matches fixed-time day-of-month step cron expressions of the form:
 *   `<minute> <hour> *\/<N> * *`
 * where minute is 0-59, hour is 0-23, N is an integer in 2..31,
 * and both month and day-of-week are `*`.
 *
 * All other cron expressions return null and use standard POSIX cron evaluation.
 */
export function parseRollingDayStepCron(cronExpression: string): RollingDayStepCron | null {
  const fields = cronExpression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return null;
  }

  const [minuteField, hourField, domField, monthField, dowField] = fields;
  if (monthField !== '*' || dowField !== '*') {
    return null;
  }
  if (!/^\d{1,2}$/.test(minuteField) || !/^\d{1,2}$/.test(hourField)) {
    return null;
  }
  const domMatch = /^\*\/(\d+)$/.exec(domField);
  if (!domMatch) {
    return null;
  }

  const minute = Number(minuteField);
  const hour = Number(hourField);
  const stepDays = Number(domMatch[1]);

  if (
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(stepDays) ||
    stepDays < 2 ||
    stepDays > 31
  ) {
    return null;
  }

  return { minute, hour, stepDays };
}

function getZonedDateParts(date: Date, tz: string): ZonedDateParts {
  let dtf = zonedDtfCache.get(tz);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    zonedDtfCache.set(tz, dtf);
  }

  const parts = dtf.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

function getTimezoneOffsetMs(utcMs: number, tz: string): number {
  const wholeSecMs = Math.floor(utcMs / 1000) * 1000;
  const p = getZonedDateParts(new Date(wholeSecMs), tz);
  const wallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  return wallMs - wholeSecMs;
}

function matchesWallClock(
  utcMs: number,
  tz: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): boolean {
  const p = getZonedDateParts(new Date(utcMs), tz);
  return (
    p.year === year &&
    p.month === month &&
    p.day === day &&
    p.hour === hour &&
    p.minute === minute &&
    p.second === 0
  );
}

function resolveLocalDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string
): Date {
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offBefore = getTimezoneOffsetMs(targetWallMs - 24 * 3_600_000, tz);
  const offAt = getTimezoneOffsetMs(targetWallMs, tz);
  const offAfter = getTimezoneOffsetMs(targetWallMs + 24 * 3_600_000, tz);

  const exactMatches: number[] = [];
  for (const off of new Set([offBefore, offAt, offAfter])) {
    const candidate = targetWallMs - off;
    if (matchesWallClock(candidate, tz, year, month, day, hour, minute)) {
      exactMatches.push(candidate);
    }
  }

  if (exactMatches.length > 0) {
    // On fall-back DST ambiguity, pick the earliest matching instant.
    return new Date(Math.min(...exactMatches));
  }

  // On spring-forward DST gap, shift forward past the gap using the pre-transition offset.
  return new Date(targetWallMs - offBefore);
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function parseValidDate(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Evaluates `<minute> <hour> *\/<N> * *` as a continuous rolling N-calendar-day cadence
 * in the schedule timezone rather than resetting on day 1 of each calendar month.
 */
function computeNextRollingDayStepRun(
  rule: RollingDayStepCron,
  tz: string,
  clock: Date,
  scheduledFor?: string | null,
  lastRunAt?: string | null
): string {
  const anchorDate = parseValidDate(scheduledFor) ?? parseValidDate(lastRunAt) ?? clock;
  const anchorParts = getZonedDateParts(anchorDate, tz);
  const clockParts = getZonedDateParts(clock, tz);

  const anchorEpochDay = Math.floor(
    Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day) / 86_400_000
  );
  const clockEpochDay = Math.floor(
    Date.UTC(clockParts.year, clockParts.month - 1, clockParts.day) / 86_400_000
  );

  let stepIndex = 0;
  if (clockEpochDay > anchorEpochDay) {
    stepIndex = Math.max(0, Math.floor((clockEpochDay - anchorEpochDay) / rule.stepDays) - 1);
  }

  while (true) {
    const targetDay = addCalendarDays(
      anchorParts.year,
      anchorParts.month,
      anchorParts.day,
      stepIndex * rule.stepDays
    );
    const candidate = resolveLocalDateTimeToUtc(
      targetDay.year,
      targetDay.month,
      targetDay.day,
      rule.hour,
      rule.minute,
      tz
    );
    if (candidate.getTime() > clock.getTime()) {
      return candidate.toISOString();
    }
    stepIndex++;
  }
}

/**
 * Deterministic calculation of next_run_at with clock injection.
 * DST-aware evaluation based on schedule timezone (defaults to UTC).
 */
export function computeNextRun(
  params: ScheduleCalculationParams,
  now: Date | string = new Date()
): string | null {
  if (params.enabled === false || params.pausedAt) {
    return null;
  }

  const clock = typeof now === 'string' ? new Date(now) : now;
  if (Number.isNaN(clock.getTime())) {
    throw new ValidationError('Invalid clock date provided for schedule calculation');
  }

  switch (params.scheduleType) {
    case 'once': {
      if (params.dueDate) {
        return validateCanonicalDueDate(params.dueDate);
      }
      return null;
    }

    case 'interval': {
      if (!params.intervalSeconds || params.intervalSeconds < MIN_INTERVAL_SECONDS) {
        return null;
      }
      const intervalMs = params.intervalSeconds * 1000;
      const nextTime = new Date(clock.getTime() + intervalMs);
      return nextTime.toISOString();
    }

    case 'cron': {
      if (!params.cronExpression) {
        return null;
      }
      try {
        const tz = params.timezone ? validateTimezone(params.timezone) : 'UTC';
        const rollingRule = parseRollingDayStepCron(params.cronExpression);
        if (rollingRule) {
          return computeNextRollingDayStepRun(
            rollingRule,
            tz,
            clock,
            params.scheduledFor,
            params.lastRunAt
          );
        }
        const interval = CronExpressionParser.parse(params.cronExpression, {
          currentDate: clock,
          tz,
        });
        const nextDate = interval.next();
        return nextDate.toISOString();
      } catch {
        return null;
      }
    }

    default:
      return null;
  }
}
