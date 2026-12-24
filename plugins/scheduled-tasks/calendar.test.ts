import { describe, expect, it } from 'vitest';
import { dateInZone, nextScheduledAt, parseSchedule, validTimeZone } from './calendar.js';

const SHANGHAI = 'Asia/Shanghai';
const NEW_YORK = 'America/New_York';

describe('parseSchedule', () => {
  it('accepts the supported shapes', () => {
    expect(parseSchedule({ kind: 'daily', time: '09:30' })).toEqual({ kind: 'daily', time: '09:30' });
    expect(parseSchedule({ kind: 'once', date: '2026-12-01', time: '08:00' })).toEqual({
      kind: 'once',
      date: '2026-12-01',
      time: '08:00',
    });
    expect(parseSchedule({ kind: 'weekly', time: '18:05', weekdays: [5, 1, 5] })).toEqual({
      kind: 'weekly',
      time: '18:05',
      weekdays: [1, 5],
    });
    expect(parseSchedule({ kind: 'monthly', time: '09:00', day: 1 })).toEqual({
      kind: 'monthly',
      time: '09:00',
      day: 1,
    });
  });

  it('rejects invalid times, dates, weekdays and unknown kinds', () => {
    expect(() => parseSchedule(null)).toThrow('请选择运行频率');
    expect(() => parseSchedule({ kind: 'daily', time: '24:00' })).toThrow('HH:mm');
    expect(() => parseSchedule({ kind: 'once', date: '2026-02-30', time: '09:00' })).toThrow('日期');
    expect(() => parseSchedule({ kind: 'weekly', time: '09:00', weekdays: [] })).toThrow('星期');
    expect(() => parseSchedule({ kind: 'weekly', time: '09:00', weekdays: [7] })).toThrow('星期');
    expect(() => parseSchedule({ kind: 'monthly', time: '09:00' })).toThrow('每月日期');
    expect(() => parseSchedule({ kind: 'monthly', time: '09:00', day: 0 })).toThrow('每月日期');
    expect(() => parseSchedule({ kind: 'monthly', time: '09:00', day: 32 })).toThrow('每月日期');
    expect(() => parseSchedule({ kind: 'monthly', time: '09:00', day: 1.5 })).toThrow('每月日期');
    expect(() => parseSchedule({ kind: 'yearly', time: '09:00' })).toThrow('不支持的运行频率');
  });
});

describe('nextScheduledAt', () => {
  it('resolves a daily wall-clock time in the stored zone', () => {
    const after = Date.UTC(2026, 0, 1, 0, 0);
    expect(nextScheduledAt({ kind: 'daily', time: '09:00' }, SHANGHAI, after)).toBe(Date.UTC(2026, 0, 1, 1, 0));
  });

  it('moves to tomorrow once today’s minute has passed', () => {
    const after = Date.UTC(2026, 0, 1, 2, 0);
    expect(nextScheduledAt({ kind: 'daily', time: '09:00' }, SHANGHAI, after)).toBe(Date.UTC(2026, 0, 2, 1, 0));
  });

  it('picks the next matching weekday', () => {
    // 2026-01-07 is a Wednesday; the next Monday is 2026-01-12.
    const after = Date.UTC(2026, 0, 7, 0, 0);
    expect(nextScheduledAt({ kind: 'weekly', time: '09:00', weekdays: [1] }, SHANGHAI, after)).toBe(
      Date.UTC(2026, 0, 12, 1, 0),
    );
  });

  it('returns null for a one-off time that has passed', () => {
    const at = Date.UTC(2026, 0, 1, 1, 0);
    const schedule = { kind: 'once' as const, date: '2026-01-01', time: '09:00' };
    expect(nextScheduledAt(schedule, SHANGHAI, at - 1)).toBe(at);
    expect(nextScheduledAt(schedule, SHANGHAI, at)).toBeNull();
  });

  it('skips a DST gap instead of firing at the wrong hour', () => {
    // 2026-03-08 02:30 does not exist in New York; the next occurrence is 03-09 02:30 EDT.
    const after = Date.UTC(2026, 2, 7, 12, 0);
    expect(nextScheduledAt({ kind: 'daily', time: '02:30' }, NEW_YORK, after)).toBe(Date.UTC(2026, 2, 9, 6, 30));
  });

  it('uses the earlier instant on a repeated fall-back minute', () => {
    const after = Date.UTC(2026, 10, 1, 0, 0);
    expect(nextScheduledAt({ kind: 'daily', time: '01:30' }, NEW_YORK, after)).toBe(Date.UTC(2026, 10, 1, 5, 30));
  });

  it('moves a monthly schedule to the next month after this month’s date has passed', () => {
    const after = Date.UTC(2026, 0, 1, 2, 0);
    expect(nextScheduledAt({ kind: 'monthly', time: '09:00', day: 1 }, SHANGHAI, after)).toBe(
      Date.UTC(2026, 1, 1, 1, 0),
    );
  });

  it('clamps a monthly date to the last day of a shorter month', () => {
    const after = Date.UTC(2026, 1, 1, 0, 0);
    expect(nextScheduledAt({ kind: 'monthly', time: '09:00', day: 31 }, SHANGHAI, after)).toBe(
      Date.UTC(2026, 1, 28, 1, 0),
    );
    expect(nextScheduledAt({ kind: 'monthly', time: '09:00', day: 31 }, SHANGHAI, Date.UTC(2028, 1, 1, 0, 0))).toBe(
      Date.UTC(2028, 1, 29, 1, 0),
    );
  });

  it('skips a monthly occurrence only when its wall-clock time falls in a DST gap', () => {
    const after = Date.UTC(2026, 2, 1, 0, 0);
    expect(nextScheduledAt({ kind: 'monthly', time: '02:30', day: 8 }, NEW_YORK, after)).toBe(
      Date.UTC(2026, 3, 8, 6, 30),
    );
  });

  it('uses the earlier instant for a monthly schedule on a repeated fall-back minute', () => {
    const after = Date.UTC(2026, 9, 31, 12, 0);
    expect(nextScheduledAt({ kind: 'monthly', time: '01:30', day: 1 }, NEW_YORK, after)).toBe(
      Date.UTC(2026, 10, 1, 5, 30),
    );
  });
});

describe('date and zone helpers', () => {
  it('formats the civil date in the task zone', () => {
    expect(dateInZone(Date.UTC(2026, 0, 1, 20, 0), SHANGHAI)).toBe('2026-01-02');
    expect(dateInZone(Date.UTC(2026, 0, 1, 20, 0), 'UTC')).toBe('2026-01-01');
  });

  it('rejects unknown zones', () => {
    expect(validTimeZone(SHANGHAI)).toBe(true);
    expect(validTimeZone('Mars/Olympus')).toBe(false);
    expect(validTimeZone('')).toBe(false);
    expect(validTimeZone(42)).toBe(false);
  });
});
