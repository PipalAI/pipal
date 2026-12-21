/// <reference lib="esnext.temporal" />
import { CronExpressionParser } from 'cron-parser';
import { localTimePattern, type RoutineSchedule } from './contracts.ts';
import { RuntimeError } from './errors.ts';

function cron(expression: string, timezone: string, now: number) {
  // Five deterministic, numeric fields. In particular, a fresh parse must never choose a random minute.
  if (expression.length > 128 || !/^[\d*/,\-]+(?: +[\d*/,\-]+){4}$/.test(expression)) {
    throw new RuntimeError(400, 'Use five numeric cron fields: minute, hour, day of month, month, day of week.');
  }
  return CronExpressionParser.parse(expression, { currentDate: now, tz: timezone });
}

export function validateTimezone(timezone: string) {
  try {
    // Temporal takes only IANA names. Intl also accepts ICU's legacy IDs, such as BST for Asia/Dhaka.
    if (!timezone || timezone.length > 128 || /^[+-]/.test(timezone)) throw new RangeError();
    new Temporal.ZonedDateTime(0n, timezone);
  } catch { throw new RuntimeError(400, 'Choose an IANA timezone such as Asia/Kolkata or UTC.'); }
  return timezone;
}

export function nextOccurrence(schedule: RoutineSchedule, now: number): number {
  validateTimezone(schedule.timezone);
  if (schedule.kind === 'once') {
    const { localTime, timezone } = schedule;
    let local: Temporal.PlainDateTime | undefined;
    let at: number;
    try {
      if (!localTimePattern.test(localTime)) throw new RangeError();
      local = Temporal.PlainDateTime.from(localTime);
      at = local.toZonedDateTime(timezone, { disambiguation: 'reject' }).epochMilliseconds;
    } catch {
      if (!local) throw new RuntimeError(400, 'Enter a valid local date and time (YYYY-MM-DDTHH:mm) without a UTC offset.');
      const earlier = local.toZonedDateTime(timezone, { disambiguation: 'earlier' });
      if (!earlier.toPlainDateTime().equals(local)) {
        throw new RuntimeError(400, `This local time does not exist in ${timezone}. Choose a different time.`);
      }
      const later = local.toZonedDateTime(timezone, { disambiguation: 'later' });
      throw new RuntimeError(400, `This local time occurs twice in ${timezone}. Switch to UTC to choose between ${earlier.toInstant()} and ${later.toInstant()}.`);
    }
    if (at <= now) throw new RuntimeError(400, 'Choose a time in the future.');
    return at;
  }
  let at = NaN;
  try { at = cron(schedule.expression, schedule.timezone, now).next().getTime(); }
  catch (error) { if (error instanceof RuntimeError) throw error; }
  // The parser can also loop or step back at a half-hour daylight-saving change, as on Lord Howe Island.
  if (!(at > now)) throw new RuntimeError(400, 'Enter a valid cron expression with a future occurrence.');
  return at;
}

/** Coalesce overdue occurrences without iterating through the entire outage. */
export function dueOccurrence(schedule: RoutineSchedule, due: number, now: number) {
  if (schedule.kind === 'once') return { scheduledAt: due, nextRunAt: null };
  let scheduledAt = due;
  let nextRunAt = NaN;
  try {
    const dates = cron(schedule.expression, schedule.timezone, due);
    nextRunAt = dates.next().getTime();
    if (nextRunAt <= now) {
      // The iterator excludes its starting second. Include a match at the beginning of this minute.
      dates.reset(new Date(Math.floor(now / 1000) * 1000 + 1000));
      // A reverse search can skip a spring-forward match. Walk forward from its result so
      // catch-up uses the same sequence as a continuously running routine through a clock change.
      scheduledAt = Math.max(due, dates.prev().getTime());
      dates.reset(new Date(scheduledAt));
      for (nextRunAt = dates.next().getTime(); nextRunAt <= now && nextRunAt > scheduledAt; nextRunAt = dates.next().getTime()) {
        scheduledAt = nextRunAt;
      }
    }
  } catch { /* Checked below. */ }
  // As in nextOccurrence(), a half-hour daylight-saving change can defeat the parser.
  if (!(scheduledAt <= now && nextRunAt > now)) throw new RuntimeError(400, 'Pipal could not calculate the run times of this schedule.');
  return { scheduledAt, nextRunAt };
}

/**
 * Pi's sleeps end on the wall clock, but Node's timers count monotonic time, which stops while the machine sleeps.
 * Check the wall clock at least once a minute, so work that came due during a suspend runs soon after it.
 */
export function wallClockTimer(callback: () => void, delayMs: number, { background }: { readonly background: boolean }) {
  const due = Date.now() + delayMs;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (left: number) => {
    const wait = Math.max(0, Math.min(left, 60_000));
    timer = setTimeout(() => left > wait && Date.now() < due ? arm(left - wait) : callback(), wait);
    if (background) timer.unref();
  };
  arm(delayMs);
  return () => clearTimeout(timer);
}
