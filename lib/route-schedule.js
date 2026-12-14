const MIN_GAP = 60_000
const INTERVAL = 10 * 60_000

// One schedule per view. Foreground dials and background checks share the
// same monotonic start time even when the underlying connection changes.
export function createRouteSchedule({ signal, check, now = () => performance.now(),
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let last, timer, running = false, urgent = false
  signal.addEventListener('abort', () => clearTimer(timer), { once: true })

  function schedule() {
    if (signal.aborted || running) return
    clearTimer(timer)
    const elapsed = now() - last
    // The first whole-millisecond delay strictly past the one-minute boundary.
    const wait = urgent ? Math.floor(MIN_GAP - elapsed) + 1 : Math.ceil(INTERVAL - elapsed)
    timer = setTimer(run, Math.max(0, wait))
    timer.unref?.()
  }

  async function run() {
    if (signal.aborted || running) return
    const start = now()
    // Timers can fire slightly early. Check the actual gap before probing.
    if (urgent ? start - last <= MIN_GAP : start - last < INTERVAL) return schedule()
    last = start
    urgent = false
    running = true
    try { await check() }
    catch { /* A failed probe must not stop monitoring the view. */ }
    finally { running = false; schedule() }
  }

  return {
    claim() {
      if (signal.aborted || running) return false
      const start = now()
      if (last !== undefined && start - last <= MIN_GAP) return false
      last = start
      urgent = false
      schedule()
      return true
    },
    unstable() {
      if (signal.aborted || last === undefined || urgent) return
      urgent = true
      schedule()
    },
  }
}
