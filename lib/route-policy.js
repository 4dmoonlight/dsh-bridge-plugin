// Classify the authenticated data channel, not the signaling path. A helper
// that predates path reporting cannot prove that a route is peer-to-peer.
export function pathInfo(route, evidence) {
  if (route === 'lan' || route === 'ipv6') return { path_kind: 'direct' }
  if (route === 'hub' || route === 'frp') return { path_kind: 'relay' }
  if (route === 'xtcp' && evidence?.path_kind === 'direct') return { path_kind: 'direct' }
  if (route === 'webrtc' && evidence) {
    const { local_type, remote_type, ice_rtt_ms, local_tunnel } = evidence
    const valid = type => ['host', 'srflx', 'prflx', 'relay'].includes(type)
    const relayed = local_type === 'relay' || remote_type === 'relay'
    const direct = valid(local_type) && valid(remote_type) && evidence.path_kind === 'direct'
    return {
      path_kind: relayed || evidence.path_kind === 'relay' ? 'relay' : direct ? 'direct' : 'unknown',
      ...(valid(local_type) && { local_type }),
      ...(valid(remote_type) && { remote_type }),
      ...(Number.isSafeInteger(ice_rtt_ms) && ice_rtt_ms > 0 && ice_rtt_ms <= 60000 && { ice_rtt_ms }),
      ...(local_tunnel === true && { local_tunnel: true }),
    }
  }
  return { path_kind: 'unknown' }
}

const CLOSE_MS = 10
const SWITCH_GAIN_MS = 100

export function pathCost(path) {
  return path.path_kind === 'direct' ? 0 : path.path_kind === 'relay' ? 2 : 1
}

// Limit the influence of one outlier in a two- or three-echo measurement.
function score(path) {
  const spread = path.rtt_spread_ms
  return path.rtt + (Number.isFinite(spread) && spread > 0 ? Math.min(50, spread / 4) : 0)
}

export function rankPaths(paths) {
  const ranked = [...paths].sort((a, b) => pathCost(a) - pathCost(b) || score(a) - score(b) || a.rtt - b.rtt)
  // Anchor each preference to the best remaining direct score. Pairwise
  // "close enough" comparisons would make sorting order-dependent.
  let slot = 0
  for (const route of ['lan', 'webrtc']) {
    const index = ranked.findIndex(p => p.route === route && p.path_kind === 'direct')
    if (index < 0 || score(ranked[index]) - score(ranked[slot]) > CLOSE_MS) continue
    const [preferred] = ranked.splice(index, 1)
    ranked.splice(slot, 0, preferred)
    slot++
  }
  return ranked
}

// The active carrier owns the confirmation so two windows or a reconnect
// cannot confirm each other's measurements. Only raw RTT counts as a gain.
export function chooseLivePath(ranked, current) {
  const active = ranked.find(p => p.active)
  const best = ranked[0]
  const previous = current.pendingSwitch
  current.pendingSwitch = undefined
  if (!active) {
    current.recheck?.()
    return
  }
  if (best === active || active.rtt - best.rtt < SWITCH_GAIN_MS) return active
  if (previous?.route === best.route && previous.path_kind === best.path_kind) return best
  current.pendingSwitch = { route: best.route, path_kind: best.path_kind }
  current.recheck?.()
  return active
}

// Measure only the authenticated echo exchanges. Keep two echoes for old
// peers, and take the median of three when both ends advertise support.
export async function sampleLatency(count, exchange) {
  const times = []
  for (let i = 0; i < (count === 3 ? 3 : 2); i++) {
    const ms = await exchange(i)
    if (!Number.isFinite(ms) || ms < 0) throw Error('timeout')
    times.push(ms)
  }
  times.sort((a, b) => a - b)
  return {
    rtt: times.length === 3 ? times[1] : (times[0] + times[1]) / 2,
    rtt_samples: times.length,
    rtt_spread_ms: Math.round(times.at(-1) - times[0]),
  }
}
