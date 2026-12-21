import type { RoutineSchedule } from '@pipal/core/contracts';

export const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const week = [1, 2, 3, 4, 5, 6, 0];
// The local digits of a one-off, formatted as if they were UTC.
const wallTime = new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' });
const formats = new Map<string, Intl.DateTimeFormat>();
export type Frequency = 'once' | 'daily' | 'weekdays' | 'weekly' | 'cron';

/** An instant in the routine's timezone, which can differ from the browser's, so the zone is named. */
export function formatRoutineTime(at: number, timezone: string) {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat(undefined, {
      timeZone: timezone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    formats.set(timezone, format);
  }
  return format.format(at);
}
export function frequencyOf(schedule?: RoutineSchedule): { frequency: Frequency; time: string; day: string } {
  const defaults = { time: '09:00', day: '1' };
  if (!schedule) return { frequency: 'weekdays', ...defaults };
  if (schedule.kind === 'once') return { frequency: 'once', ...defaults };
  const match = /^(\d{1,2}) +(\d{1,2}) +\* +\* +(\*|1-5|[0-7](?:,[0-7])*)$/.exec(schedule.expression);
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23) return { frequency: 'cron', ...defaults };
  const [, minute, hour, field] = match;
  // Cron accepts both 0 and 7 for Sunday, but rejects duplicate days.
  const values = field.replaceAll('7', '0').split(',');
  if (new Set(values).size !== values.length) return { frequency: 'cron', ...defaults };
  const day = values.sort().join(',');
  return { frequency: day === '*' ? 'daily' : day === '1-5' ? 'weekdays' : 'weekly',
    time: hour.padStart(2, '0') + ':' + minute.padStart(2, '0'), day };
}
export function describeSchedule(schedule: RoutineSchedule) {
  if (schedule.kind === 'once') {
    const local = new Date(schedule.localTime + 'Z');
    return 'Once · ' + (Number.isNaN(local.getTime()) ? schedule.localTime : wallTime.format(local)) + ' · ' + schedule.timezone;
  }
  const { frequency, time, day } = frequencyOf(schedule);
  const label = frequency === 'daily' ? 'Daily' : frequency === 'weekdays' ? 'Weekdays'
    : day.includes(',') ? week.filter(i => day.includes(String(i))).map(i => days[i].slice(0, 3)).join(', ') : days[Number(day)];
  return (frequency === 'cron' ? schedule.expression : label + ' at ' + time) + ' · ' + schedule.timezone;
}
