// Run deadlines on a clock that moves only when a test advances it, so machine load cannot decide when they pass.
// Advancing runs the deadline checks that come due and waits for them.
export function manualClock() {
  let time = Date.now();
  const timers = new Set<{ at: number; check(): unknown }>();
  return {
    now: () => time,
    setTimer(check: () => unknown, delayMs: number) {
      const timer = { at: time + delayMs, check };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    async advance(ms: number) {
      time += ms;
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at <= time && timers.delete(timer)) await timer.check();
      }
    }
  };
}
