import { pathInfo, rankPaths } from './route-policy.js'

// The panel and all views of a peer share one set of RTT samples. Keep full
// precision for ranking and round only when producing the UI response.
const GAP = 60_000
const LIFETIME = 10 * 60_000

export function createRouteSurvey(now = () => performance.now()) {
  let last = -Infinity, pending, result, compared = false, ranking = []
  const remaining = () => Math.max(0, Math.floor(GAP - (now() - last)) + 1)

  function begin(forOpen = false) {
    if (pending || remaining() && (!forOpen || compared)) return
    last = now()
    const controller = new AbortController()
    const scores = new Map()
    let done
    const work = {
      promise: new Promise(resolve => { done = resolve }),
      cancel() { controller.abort(); done() },
    }
    pending = work
    return {
      signal: controller.signal,
      onMeasure(route, rtt, details) {
        if (!Number.isFinite(rtt) || rtt < 0) return
        const { rtt_samples, rtt_spread_ms } = details || {}
        scores.set(route, { route, rtt, ...pathInfo(route, details),
          ...([2, 3].includes(rtt_samples) && { rtt_samples, rtt_spread_ms }) })
      },
      finish({ ping = false, attempted = true } = {}) {
        if (pending !== work) return
        pending = undefined
        compared = attempted && !ping
        const routes = [...scores.values()].sort((a, b) => a.rtt - b.rtt)
          .map(({ rtt, ...row }) => ({ ...row, rtt_ms: Math.max(1, Math.round(rtt)) }))
        ranking = compared ? rankPaths(scores.values()) : []
        result = { routes, route_preview: !ping, hub_rtt_ms: routes.find(r => r.route === 'hub')?.rtt_ms ?? null,
          ...(ranking.length && { recommended_route: ranking[0].route }) }
        done()
      },
    }
  }

  return {
    begin,
    get pending() { return pending?.promise },
    snapshot() {
      if (pending || now() - last >= LIFETIME) return
      const retry_ms = remaining()
      if (!result) return retry_ms ? { routes: [], retry_ms } : undefined
      if (result.routes.length || retry_ms) return { ...result, retry_ms }
    },
    // A legacy ping or a failed preview request cannot pick the actual path.
    winner() {
      if (!pending && remaining()) return result?.routes.find(r => r.route === ranking[0]?.route)
    },
    ranked() { return !pending && remaining() ? ranking : [] },
    invalidate() {
      // The cancelled scan may already have contacted the peer.
      if (pending) compared = true
      pending?.cancel()
      pending = undefined
      ranking = []
      result = undefined
    },
  }
}
