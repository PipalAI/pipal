/// <reference lib="esnext.temporal" />
import { localTimePattern, type RoutineSchedule } from './contracts.ts';
import { RuntimeError } from './errors.ts';

function field(text: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new RangeError();
    const [, wildcard, from, to, by] = match;
    const start = Number(from ?? min);
    const end = Number(to ?? (wildcard || by ? max : start));
    const step = Number(by ?? 1);
    if (start < min || end > max || start > end || !step) throw new RangeError();
    for (let n = start; n <= end; n += step) {
      // Weekdays 0 and 7 are the same Sunday. Allow both in one range, e.g. 0-7.
      if (max === 7 && n === 7 && start === 0) continue;
      const value = max === 7 ? n % 7 : n;
      if (values.has(value)) throw new RangeError();
      values.add(value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

function cron(expression: string, timezone: string, now: number, due = now) {
  if (expression.length > 128 || !/^[\d*/,\-]+(?: +[\d*/,\-]+){4}$/.test(expression)) {
    throw new RuntimeError(400, 'Use five numeric cron fields: minute, hour, day of month, month, day of week.');
  }
  const [minute, hour, date, month, weekday] = expression.split(/ +/);
  const minutes = field(minute, 0, 59);
  const hours = field(hour, 0, 23);
  const months = field(month, 1, 12);
  // A date or a weekday can match. Only a literal '*' leaves a day field unrestricted.
  const days = date === '*' ? undefined : field(date, 1, 31);
  const weekdays = weekday === '*' ? undefined : field(weekday, 0, 7);
  if (days && !weekdays && days[0] > 29 && months.every(m => new Temporal.PlainYearMonth(2000, m).daysInMonth < days[0])) {
    throw new RangeError();
  }
  const minuteMs = 60_000, dayMs = 1440 * minuteMs;
  // Leap days can be eight years apart across a non-leap century.
  const horizon = 8 * 366 * dayMs;
  const zoned = (at: number) => Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(timezone);

  // The bounds already include the UTC offset. Read local calendar fields without applying the host's zone.
  function wallTime(from: number, until: number, reverse = false) {
    const start = Math.floor((reverse ? until - 1 : from) / dayMs) * dayMs;
    for (let base = start; base < until && base + dayMs > from; base += reverse ? -dayMs : dayMs) {
      const date = new Date(base);
      if (!months.includes(date.getUTCMonth() + 1)) {
        base = reverse ? date.setUTCDate(1) : date.setUTCMonth(date.getUTCMonth() + 1, 0);
        continue;
      }
      if ((days || weekdays) && !days?.includes(date.getUTCDate()) && !weekdays?.includes(date.getUTCDay())) continue;
      for (const hour of reverse ? hours.toReversed() : hours) {
        const at = base + hour * 60 * minuteMs;
        if (at >= until || at + 59 * minuteMs < from) continue;
        const inside = (m: number) => at + m * minuteMs >= from && at + m * minuteMs < until;
        const minute = reverse ? minutes.findLast(inside) : minutes.find(inside);
        if (minute !== undefined) return at + minute * minuteMs;
      }
    }
    return Infinity;
  }

  // Visit intervals of constant offset in instant order, even when local dates go backwards.
  const previous = (end: number) => Math.max(due, zoned(end).getTimeZoneTransition('previous')?.epochMilliseconds ?? due);
  const current = zoned(now);
  const first = due === now ? now : previous(now + 1);
  function find(reverse = false) {
    let cursor = current, start = first;
    while (Math.abs(cursor.epochMilliseconds - now) < horizon) {
      const next = reverse ? null : cursor.getTimeZoneTransition('next');
      const end = reverse ? cursor.epochMilliseconds + 1 : Math.min(now + horizon, next?.epochMilliseconds ?? Infinity);
      const offset = cursor.offsetNanoseconds / 1e6;
      const after = start + offset;
      // Every-hour schedules see both copies of a repeated hour. Restricted hours run only once.
      const before = hours.length < 24 && due < start ? start + zoned(start - 1).offsetNanoseconds / 1e6 : after;
      const from = Math.max(before, after, (reverse ? now - horizon : now + 1) + offset);
      const until = end + offset;
      const hit = wallTime(from, until, reverse);
      if (before < after && (!reverse || hit === Infinity)) {
        // Shift just the first missing match, within its original date and before the next real match.
        const missed = wallTime(before, after);
        const shifted = missed + (after - before);
        if (shifted >= from && shifted < until && Math.floor(missed / dayMs) === Math.floor(shifted / dayMs)
            && wallTime(after, shifted) === Infinity) return shifted - offset;
      }
      if (hit !== Infinity) return hit - offset;
      if (reverse && start === due) return due;
      if (!reverse && !next) break;
      cursor = next ?? zoned(start - 1);
      start = next?.epochMilliseconds ?? previous(start);
    }
    throw new RangeError();
  }
  return { scheduledAt: due === now ? due : find(true), nextRunAt: find() };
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
  try { return cron(schedule.expression, schedule.timezone, now).nextRunAt; }
  catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError(400, 'Enter a valid cron expression with a future occurrence.');
  }
}

/** Coalesce overdue occurrences without iterating through the entire outage. */
export function dueOccurrence(schedule: RoutineSchedule, due: number, now: number) {
  if (schedule.kind === 'once') return { scheduledAt: due, nextRunAt: null };
  try {
    if (due > now) throw new RangeError();
    return cron(schedule.expression, schedule.timezone, now, due);
  } catch { throw new RuntimeError(400, 'Pipal could not calculate the run times of this schedule.'); }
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
