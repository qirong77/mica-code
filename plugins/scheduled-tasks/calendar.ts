import { isRecord } from '@packages/mica-common/guards.js';

export type Schedule =
  | { kind: 'once'; date: string; time: string }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; weekdays: number[] }
  | { kind: 'monthly'; time: string; day: number };

const DAY = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function runtimeTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    if (formatters.size >= 32) formatters.clear();
    formatters.set(timeZone, format);
  }
  return format;
}

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 100) return false;
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

function civilMinute(at: number, timeZone: string): number {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(at)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

export function dateInZone(at: number, timeZone: string): string {
  return new Date(civilMinute(at, timeZone)).toISOString().slice(0, 10);
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

export function parseSchedule(raw: unknown): Schedule {
  if (!isRecord(raw)) throw new Error('请选择运行频率');
  const { kind, date, time, weekdays, day } = raw;
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('时间须为 24 小时制 HH:mm');
  }
  if (kind === 'once') {
    if (!validDate(date)) throw new Error('请选择有效的运行日期');
    return { kind, date, time };
  }
  if (kind === 'daily') return { kind, time };
  if (kind === 'weekly') {
    if (
      !Array.isArray(weekdays) ||
      !weekdays.length ||
      weekdays.length > 7 ||
      weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
    ) {
      throw new Error('每周至少选择一个有效的星期');
    }
    return { kind, time, weekdays: [...new Set<number>(weekdays)].sort((a, b) => a - b) };
  }
  if (kind === 'monthly') {
    if (!Number.isInteger(day) || (day as number) < 1 || (day as number) > 31) {
      throw new Error('每月日期须为 1 至 31 的整数');
    }
    return { kind, time, day: day as number };
  }
  throw new Error('不支持的运行频率');
}

/** Resolve a wall-clock minute using offsets on both sides of a clock change.
 * Gaps have no match; on a repeated minute use the earlier match only. */
function instantFor(civil: number, timeZone: string): number | null {
  let earliest = Infinity;
  for (const probe of [civil - DAY, civil, civil + DAY]) {
    const guess = civil - (civilMinute(probe, timeZone) - probe);
    if (guess < earliest && civilMinute(guess, timeZone) === civil) earliest = guess;
  }
  return Number.isFinite(earliest) ? earliest : null;
}

export function nextScheduledAt(schedule: Schedule, timeZone: string, after: number): number | null {
  if (schedule.kind === 'once') {
    const instant = instantFor(Date.parse(`${schedule.date}T${schedule.time}:00Z`), timeZone);
    return instant != null && instant > after ? instant : null;
  }
  const [hour, minute] = schedule.time.split(':').map(Number);
  const timeOfDay = (hour * 60 + minute) * 60_000;
  if (schedule.kind === 'monthly') {
    const civil = new Date(civilMinute(after, timeZone));
    // 最多再看四个月：当月已过、或者下个月的钟点落在夏令时跳过的空档里。
    for (let offset = 0; offset < 4; offset++) {
      const month = new Date(Date.UTC(civil.getUTCFullYear(), civil.getUTCMonth() + offset, 1));
      const year = month.getUTCFullYear();
      const index = month.getUTCMonth();
      // 29–31 日遇到天数不足的月份取当月最后一天，不跳过整月。
      const lastDay = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
      const chosenDay = Math.min(schedule.day, lastDay);
      const instant = instantFor(Date.UTC(year, index, chosenDay, hour, minute), timeZone);
      if (instant != null && instant > after) return instant;
    }
    return null;
  }
  const today = Math.floor(civilMinute(after, timeZone) / DAY) * DAY;
  // Up to two weeks: the first eligible weekday can fall in a DST gap.
  for (let day = 0; day < 15; day++) {
    const civilDay = today + day * DAY;
    if (schedule.kind === 'weekly' && !schedule.weekdays.includes(new Date(civilDay).getUTCDay())) continue;
    const instant = instantFor(civilDay + timeOfDay, timeZone);
    if (instant != null && instant > after) return instant;
  }
  return null;
}
