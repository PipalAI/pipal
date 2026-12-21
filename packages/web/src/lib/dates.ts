export const chatClock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
export const chatDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

// Browsers can format dates even when they withhold the resolved locale settings.
function options(format?: Intl.DateTimeFormat) {
  try { return (format ?? new Intl.DateTimeFormat()).resolvedOptions(); }
  catch { return undefined; }
}

export const gregorian = options(chatDate)?.calendar === 'gregory';

// The user can change time zones while a tab stays open.
export function browserTimezone() {
  return options()?.timeZone || undefined;
}
