import { expect, it, vi } from 'vitest';
import { dueOccurrence, nextOccurrence, wallClockTimer } from '../src/routine-schedule.ts';

const zone = 'America/New_York';
const at = Date.parse;
it('resolves one-off local times and rejects missing or ambiguous daylight-saving times', () => {
  const next = (localTime: string, timezone: string = zone) => nextOccurrence({ kind: 'once', localTime, timezone }, at('2027-01-01Z'));
  expect(next('2027-03-15T09:00')).toBe(at('2027-03-15T13:00:00Z'));
  expect(next('2027-03-15T09:00', 'Asia/Kolkata')).toBe(at('2027-03-15T03:30:00Z'));
  expect(next('2027-03-15T09:00:59.999')).toBe(at('2027-03-15T13:00:59.999Z'));
  expect(() => next('2027-03-14T02:30')).toThrow(/does not exist in America\/New_York/);
  expect(() => next('2027-11-07T01:30')).toThrow(/occurs twice.*2027-11-07T05:30:00Z.*2027-11-07T06:30:00Z/);
  expect(() => next('2027-04-04T01:45', 'Australia/Lord_Howe')).toThrow(/2027-04-03T14:45:00Z.*2027-04-03T15:15:00Z/);
  expect(() => next('2027-10-03T02:15', 'Australia/Lord_Howe')).toThrow(/does not exist/);
  for (const time of ['2027-02-31T12:00', '2027-05-04T12:00Z', '2027-03-15T09:00:60']) {
    expect(() => next(time)).toThrow(/valid local date and time/);
  }
  expect(() => next('2026-01-01T00:00')).toThrow(/future/);
  expect(() => next('2027-03-15T09:00', 'Mars/Olympus')).toThrow(/timezone/);
});
it('uses local weekdays and accepts deterministic five-field expressions', () => {
  const next = (expression: string) => nextOccurrence({ kind: 'cron', expression, timezone: zone }, at('2027-03-12T14:00:00Z'));
  expect(next('0 9 * * 1-5')).toBe(at('2027-03-15T13:00:00Z'));
  for (const expr of ['* * * *', '* * * * * *', 'H * * * *', '70 * * * *', '0 0 31 2 *',
    '*/0 * * * *', '5-3 0 * * *', '5,5 * * * *', '0 1 * * 0,7', '0 0 28,31,31 2 *', '0 9 * * 8']) expect(() => next(expr)).toThrow();
});
it.each([
  ['* * * * *', 'UTC', '2026-01-01T00:00Z', '2028-02-29T22:15:17Z', '2028-02-29T22:15Z', '2028-02-29T22:16Z'],
  ['30 2 * * *', zone, '2027-03-10T07:30Z', '2027-03-14T07:45Z', '2027-03-14T07:30Z', '2027-03-15T06:30Z'],
  // After 02:00 shifts to 03:00, continuous dispatch skips the missing 02:30.
  ['0,30 2 * * *', zone, '2027-03-13T07:30Z', '2027-03-14T07:15Z', '2027-03-14T07:00Z', '2027-03-15T06:00Z'],
  ['0,30 2 * * *', zone, '2027-03-13T07:30Z', '2027-03-14T07:45Z', '2027-03-14T07:00Z', '2027-03-15T06:00Z'],
  ['30 1 * * *', zone, '2027-11-03T05:30Z', '2027-11-07T06:10Z', '2027-11-07T05:30Z', '2027-11-08T06:30Z'],
  // This rollback crosses midnight, so the previous run's local date is ahead of the current date.
  ['0 0 * * *', 'America/St_Johns', '2010-11-06T02:30Z', '2010-11-07T02:31Z', '2010-11-07T02:30Z', '2010-11-08T03:30Z'],
  ['0 * * * *', 'Australia/Lord_Howe', '2027-04-03T13:00Z', '2027-04-03T15:15Z', '2027-04-03T14:00Z', '2027-04-03T15:30Z'],
  ['0 2 * * *', 'Pacific/Chatham', '2026-09-20T13:15Z', '2026-09-26T14:00Z', '2026-09-26T13:15Z', '2026-09-27T12:15Z'],
  ['0 9 * * 1-5', 'Asia/Kolkata', '2027-02-01T03:30Z', '2027-02-05T03:30Z', '2027-02-05T03:30Z', '2027-02-08T03:30Z']
])('coalesces missed occurrences of %s in %s from %s to %s', (expression, timezone, due, now, latest, next) => {
  expect(dueOccurrence({ kind: 'cron', expression, timezone }, at(due), at(now))).toEqual({ scheduledAt: at(latest), nextRunAt: at(next) });
});

it('takes IANA timezone names only, so a legacy abbreviation cannot pick an unexpected zone', () => {
  const next = (timezone: string) => nextOccurrence({ kind: 'cron', expression: '0 9 * * *', timezone }, at('2027-07-01T00:00Z'));
  // Intl reads BST as Asia/Dhaka, AST as America/Anchorage and NST as Pacific/Auckland.
  for (const timezone of ['BST', 'AST', 'NST', 'IST', 'PST', 'SystemV/AST4', '+05:30', '']) expect(() => next(timezone)).toThrow(/IANA timezone/);
  expect(next('Europe/London')).toBe(at('2027-07-01T08:00Z'));
  expect(next('US/Eastern')).toBe(at('2027-07-01T13:00Z'));
  expect(next('Asia/Calcutta')).toBe(at('2027-07-01T03:30Z'));
});

it.each([
  // Lord Howe repeats 01:30–01:59. An hourly schedule includes both copies, a daily one runs once.
  ['05  08 * * 7', 'Australia/Lord_Howe', '2027-03-27T21:05Z', '2027-04-03T21:35Z', '2027-04-10T21:35Z'],
  ['0 * * * *', 'Australia/Lord_Howe', '2027-04-03T14:00Z', '2027-04-03T15:30Z', '2027-04-03T16:30Z'],
  ['30 * * * *', 'Australia/Lord_Howe', '2027-04-03T14:30Z', '2027-04-03T15:00Z', '2027-04-03T16:00Z'],
  ['30 1 * * *', 'Australia/Lord_Howe', '2027-04-02T14:30Z', '2027-04-03T14:30Z', '2027-04-04T15:00Z'],
  ['30 * * * *', 'Australia/Lord_Howe', '2027-10-02T15:00Z', '2027-10-02T15:30Z', '2027-10-02T16:30Z'],
  ['15 2 * * *', 'Australia/Lord_Howe', '2027-10-01T15:45Z', '2027-10-02T15:45Z', '2027-10-03T15:15Z'],
  // A shifted 02:15 can run at 02:45 only if a real occurrence has not already taken its place.
  ['15,30 2 * * *', 'Australia/Lord_Howe', '2027-10-01T16:00Z', '2027-10-02T15:30Z', '2027-10-03T15:15Z'],
  ['15,55 2 * * *', 'Australia/Lord_Howe', '2027-10-01T16:25Z', '2027-10-02T15:45Z', '2027-10-02T15:55Z'],
  // Chatham changes at :45. Real minutes exist on both sides of the jump.
  ['0 * * * *', 'Pacific/Chatham', '2027-04-03T13:15Z', '2027-04-03T14:15Z', '2027-04-03T15:15Z'],
  ['0 * * * *', 'Pacific/Chatham', '2027-09-25T12:15Z', '2027-09-25T13:15Z', '2027-09-25T14:15Z'],
  ['0 0 * * *', 'Pacific/Apia', '2011-12-29T10:00Z', '2011-12-30T10:00Z', '2011-12-31T10:00Z'],
  ['0 0 29 2 *', 'UTC', '2096-02-29T00:00Z', '2104-02-29T00:00Z', '2108-02-29T00:00Z'],
  ['0 0 31 2 1', 'UTC', '2027-01-31T00:00Z', '2027-02-01T00:00Z', '2027-02-08T00:00Z'],
  ['5-20/10 8/4 * 1,12 0-7', 'UTC', '2027-01-31T20:05Z', '2027-01-31T20:15Z', '2027-12-01T08:05Z']
])('agrees on %s in %s for preview and catch-up from %s', (expression, timezone, start, first, second) => {
  const schedule = { kind: 'cron' as const, expression, timezone };
  expect(nextOccurrence(schedule, at(start))).toBe(at(first));
  expect(nextOccurrence(schedule, at(first))).toBe(at(second));
  expect(dueOccurrence(schedule, at(start), at(first) + 999)).toEqual({ scheduledAt: at(first), nextRunAt: at(second) });
});

it('counts only future wall times when a routine starts just after a clock change', () => {
  const next = (expression: string, from: string) => nextOccurrence({ kind: 'cron', expression, timezone: zone }, at(from));
  expect(next('30 1 * * *', '2027-11-07T06:10Z')).toBe(at('2027-11-07T06:30Z'));
  expect(next('30 2 * * *', '2027-03-14T07:10Z')).toBe(at('2027-03-15T06:30Z'));
});

it('fires a timer within a minute of its wall-clock time after the machine sleeps, and never after its monotonic time', () => {
  vi.useFakeTimers();
  try {
    const slept = vi.fn();
    wallClockTimer(slept, 24 * 3600_000, { background: true });
    // A suspend moves the wall clock but not the timers.
    vi.setSystemTime(Date.now() + 24 * 3600_000 - 10_000);
    vi.advanceTimersByTime(59_999);
    expect(slept).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(slept).toHaveBeenCalledOnce();
    const steppedBack = vi.fn();
    wallClockTimer(steppedBack, 90_000, { background: false });
    vi.setSystemTime(Date.now() - 3600_000);
    vi.advanceTimersByTime(90_000);
    expect(steppedBack).toHaveBeenCalledOnce();
    const disarmed = vi.fn();
    wallClockTimer(disarmed, 120_000, { background: true })();
    vi.advanceTimersByTime(120_000);
    expect(disarmed).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
