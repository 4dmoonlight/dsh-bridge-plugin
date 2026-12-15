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

// Only a confirmed direct path gets the first tier. A known relay is the
// last resort. RTT breaks ties within a tier, keeping the current path on ties.
export function pathCost(path) {
  return path.path_kind === 'direct' ? 0 : path.path_kind === 'relay' ? 2 : 1
}

export function rankPaths(paths, active) {
  return [...paths].sort((a, b) => pathCost(a) - pathCost(b) || a.rtt - b.rtt ||
    Number(b.route === active) - Number(a.route === active))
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
