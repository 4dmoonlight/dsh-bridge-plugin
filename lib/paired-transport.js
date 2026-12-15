// TLS 1.3 with mutually pinned device certificates. The fixed-size lease preface
// and admission byte are inside TLS. Browser bytes start only after admission.
import { connect, createServer } from 'node:net'
import { addAbortListener, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { readBytes } from './lan-offer.js'
import { pathCost, pathInfo, rankPaths } from './route-policy.js'
import { failureReason } from './connection-log.js'
import { createHash } from 'node:crypto'
import { acceptMux } from './relay-mux.js'
import { relayClientTls, relayServerTls, peerFingerprint, relayError } from './relay-transport.js'
import { createProbes, peerPaths, probeBinding, serveProbes } from './peer-paths.js'
import { fastestCarrier, latencyBinding, measureLatency, PREVIEW_TIMEOUT_MS, serveLatency } from './route-latency.js'

const LEASE = /^[a-zA-Z0-9_-]{32}$/
const ACK = 1
const MAX_PENDING = 24

function supportsLatency(lease) {
  return lease.paths === true && lease.latency === true && !lease.hub_only
}

// Bind the Google-authorized connection to the viewer's local authority and
// browser grant. A forged Hub control frame cannot substitute another grant.
function binding(info) {
  return createHash('sha256').update(JSON.stringify([info.lease_id, info.authority, info.grant_hash, info.expires_at])).digest()
}

export function createPairedHost({ certificate, peer, target, signal, log = () => {} }) {
  const leases = new Map()
  const sockets = new Set()
  let activeStreams = 0
  const listeners = new Set()
  const closeLease = id => {
    const lease = leases.get(id)
    if (!lease) return
    leases.delete(id)
    clearTimeout(lease.timer)
    lease.probe?.destroy()
    for (const socket of lease.carriers) socket.destroy()
    if (!lease.info.preview) target.closeLease?.(id)
  }
  signal.addEventListener('abort', () => {
    for (const listener of listeners) listener.close()
    for (const id of leases.keys()) closeLease(id)
    for (const socket of sockets) socket.destroy()
  }, { once: true })

  async function accept(raw, expectedLease, route = expectedLease ? 'hub' : 'frp', probe) {
    if (signal.aborted || sockets.size >= MAX_PENDING) return raw.destroy()
    sockets.add(raw)
    raw.on('error', () => {})
    raw.once('close', () => sockets.delete(raw))
    let tls, admittedLeaseId = expectedLease, measuring = false
    try {
      raw.setNoDelay?.(true)
      tls = await relayServerTls(raw, certificate, true)
      const fingerprint = peerFingerprint(tls)
      const header = await readBytes(tls, 64)
      const id = header.subarray(0, 32).toString('ascii')
      const lease = leases.get(id)
      if (lease) admittedLeaseId = id
      if (signal.aborted || !lease || expectedLease && id !== expectedLease || lease.info.expires_at <= Date.now() ||
          peer(lease.info.viewer_id)?.fingerprint !== fingerprint ||
          probe && lease.probe !== probe) {
        throw relayError('device_not_paired', 403)
      }
      const proof = lease.binding
      if (lease.info.hub_only && route !== 'hub') throw relayError('device_not_paired', 403)
      if (route === 'probe') {
        if (!lease.info.paths || expectedLease !== id || !header.subarray(32).equals(probeBinding(proof))) {
          throw relayError('device_not_paired', 403)
        }
        lease.probe?.destroy()
        lease.probe = tls
        tls.once('close', () => { if (lease.probe === tls) lease.probe = null })
        tls.write(Buffer.from([ACK]))
        serveProbes({ tls, lease, accept, signal, log })
        return
      }
      let presented = header.subarray(32)
      if (supportsLatency(lease.info) && presented.equals(latencyBinding(proof))) {
        measuring = true
        if (lease.info.preview) {
          // Keep the measuring socket revocable, but never attach a browser
          // mux to it, even if a viewer sends the normal proof after the echo.
          lease.carriers.add(tls)
          tls.once('close', () => lease.carriers.delete(tls))
          await serveLatency(tls, true, lease.info.rtt_samples)
          tls.end(() => tls.destroy())
          return
        }
        presented = await serveLatency(tls, false, lease.info.rtt_samples)
        measuring = false
        if (signal.aborted || leases.get(id) !== lease || lease.info.expires_at <= Date.now() ||
            peer(lease.info.viewer_id)?.fingerprint !== fingerprint ||
            probe && lease.probe !== probe) throw relayError('device_not_paired', 403)
      }
      if (lease.info.preview || !presented.equals(proof)) throw relayError('device_not_paired', 403)
      // The viewer drains existing streams with GOAWAY after switching. Keep
      // all admitted sockets bound to lease revocation and expiry meanwhile.
      if (!lease.info.latency) lease.socket?.destroy()
      lease.carriers.add(tls)
      lease.socket = tls
      lease.admittedRaw = raw
      log('carrier.accept', { leaseId: id, route })
      tls.once('close', () => {
        lease.carriers.delete(tls)
        if (lease.socket === tls) { lease.socket = null; lease.admittedRaw = null }
      })
      tls.write(Buffer.from([ACK]))
      // The XTCP listener is dedicated to the successfully punched tunnel.
      const kind = route === 'xtcp' ? 'direct' : pathInfo(route, raw.pathInfo).path_kind
      acceptMux(tls, stream => {
        if (signal.aborted || leases.get(id) !== lease || !lease.carriers.has(tls) ||
            (!lease.info.latency && lease.socket !== tls) || lease.info.expires_at <= Date.now() ||
            activeStreams >= MAX_PENDING) return stream.destroy()
        activeStreams++
        stream.once('close', () => { activeStreams-- })
        target.accept(lease.info, stream, route, { paired: true, pathKind: kind })
      })
    } catch (error) {
      if (!measuring && admittedLeaseId && leases.has(admittedLeaseId) && !probe?.destroyed) {
        log('carrier.rejected', { leaseId: admittedLeaseId, route, reason: failureReason(error) })
      }
      tls?.destroy()
      raw.destroy()
    }
  }

  return {
    async listen(port, route = 'frp') {
      signal.throwIfAborted()
      const listener = createServer(raw => { void accept(raw, undefined, route) })
      listeners.add(listener)
      listener.once('close', () => listeners.delete(listener))
      listener.maxConnections = MAX_PENDING
      listener.listen({ host: '127.0.0.1', port, exclusive: true })
      try { await once(listener, 'listening', { signal }) }
      catch (err) { listener.close(); throw err }
      listener.on('error', () => listener.close())
      return listener.address().port
    },
    accept,
    closeLease,
    renew(id, expires) {
      const lease = leases.get(id)
      if (!lease?.info.renewable || lease.info.preview || lease.info.expires_at <= Date.now() ||
          peer(lease.info.viewer_id)?.fingerprint !== lease.info.viewer_fingerprint ||
          !target.renew(id, expires)) return false
      clearTimeout(lease.timer)
      lease.info.expires_at = expires
      lease.timer = setTimeout(() => closeLease(id), expires - Date.now())
      lease.timer.unref()
      return true
    },
    add(info) {
      if (info.preview && (info.preview !== true || !supportsLatency(info))) return
      if (!LEASE.test(info.lease_id) || !peer(info.viewer_id) || signal.aborted || leases.has(info.lease_id) || leases.size >= 16) return
      const timer = setTimeout(() => closeLease(info.lease_id), Math.max(0, info.expires_at - Date.now()))
      timer.unref()
      // Keep the original TLS admission binding stable across renewals and route changes.
      leases.set(info.lease_id, { info: { ...info }, binding: binding(info), timer, socket: null, carriers: new Set() })
      return true
    },
  }
}

// Race only preparation. Sending the admission preface on two paths would allow
// a late standby to replace an already admitted HTTP/2 connection on the host.
export async function selectCarrier({ prepare, admit, signal, prefer, standby, headStart, onFailure }) {
  const attempts = new Map()
  const controllers = new Map()
  let winner, wake
  const early = new Promise(resolve => { wake = resolve })
  const timer = standby ? setTimeout(wake, headStart) : null
  signal.addEventListener('abort', wake, { once: true })
  function start(route, wait) {
    const controller = new AbortController()
    controllers.set(route, controller)
    const pathSignal = AbortSignal.any([signal, controller.signal])
    const promise = (async () => {
      try {
        if (wait) await early
        pathSignal.throwIfAborted()
        const socket = await prepare(route, pathSignal)
        return { route, socket }
      } catch (error) { return { route, error } }
    })()
    attempts.set(route, promise)
  }
  try {
    start(prefer, false)
    if (standby) start(standby, true)
    while (attempts.size) {
      const result = await Promise.race(attempts.values())
      signal.throwIfAborted()
      attempts.delete(result.route)
      if (result.error) {
        onFailure(result.route, result.error)
        wake()
        if (!attempts.size) throw result.error
        continue
      }
      // From this point a lost ACK is ambiguous. Never send the preface again
      // on another candidate for this attempt.
      try { await admit(result.socket) }
      catch (error) { onFailure(result.route, error); throw error }
      signal.throwIfAborted()
      winner = result.route
      return result
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', wake)
    for (const [route, controller] of controllers) if (route !== winner) controller.abort()
    wake()
  }
}

// Give on-link addresses a short head start before starting native helpers.
// The deadline applies to preparation only, never to a winning data stream.
async function tryPeerPaths({ routes, prepare, signal, onFailure, timeout }) {
  if (!routes.length) return
  const controllers = new Map()
  let winner
  const deadline = setTimeout(() => {
    for (const [route, stop] of controllers) {
      if (!stop.signal.aborted) onFailure(route, Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }))
      stop.abort()
    }
  }, timeout)
  const attempts = routes.map(async route => {
    const stop = new AbortController()
    controllers.set(route, stop)
    const pathSignal = AbortSignal.any([signal, stop.signal])
    let listener
    try {
      if (routes.length > 1 && !['lan', 'ipv6'].includes(route)) await delay(250, null, { signal: pathSignal })
      const aborted = new Promise((_, reject) => {
        listener = addAbortListener(pathSignal, () => reject(pathSignal.reason))
      })
      const socket = await Promise.race([prepare(route, pathSignal), aborted])
      pathSignal.throwIfAborted()
      return { route, socket }
    } catch (error) {
      if (!pathSignal.aborted) onFailure(route, error)
      stop.abort()
      throw error
    } finally { listener?.[Symbol.dispose]() }
  })
  try {
    winner = await Promise.any(attempts)
    return winner
  } catch {
    signal.throwIfAborted()
  } finally {
    clearTimeout(deadline)
    for (const [route, stop] of controllers) if (route !== winner?.route) stop.abort()
  }
}

// A new ICE negotiation can turn a previously direct path into TURN. Recheck
// every prepared socket before committing the one application admission proof.
async function reuseCarrier({ route, ranking, all, signal, prepare, onFailure }) {
  const candidates = ranking.filter(p => all.includes(p.route))
  if (!candidates.length) candidates.push({ route })
  // A timeout on the first choice must leave time to try other measured
  // direct paths. Bound the combined fallback budget even on a large list.
  const deadline = performance.now() + PREVIEW_TIMEOUT_MS + 4500
  const ready = []
  let best
  try {
    for (const [index, candidate] of candidates.entries()) {
      const left = Math.ceil(deadline - performance.now())
      if (left <= 0) break
      const peers = candidates.slice(index).filter(p => p.path_kind === candidate.path_kind).length
      const timeout = index ? Math.max(1, Math.floor(left / peers)) : PREVIEW_TIMEOUT_MS
      const result = await tryPeerPaths({ routes: [candidate.route], prepare, signal, onFailure, timeout })
      if (!result) continue
      const info = pathInfo(result.route, result.socket.pathInfo)
      ready.push({ ...result, ...info, rtt: candidate.rtt })
      // Only continue if traversal degraded and another path could improve it.
      if (!candidate.path_kind || info.path_kind === 'direct' || info.path_kind === candidate.path_kind) break
    }
    signal.throwIfAborted()
    best = rankPaths(ready.filter(p => !p.socket.destroyed))[0]
    // Cached samples are only hints. Admission still needs the full preface.
    if (best) return { route: best.route, socket: best.socket }
  } finally {
    for (const other of ready) if (other !== best) other.socket.destroy()
  }
}

export async function dialPaired({ peer, certificate, lease, relay, stcp, xtcp, preferred, signal, onRoute, onMeasure, onRouteFailure,
  current, reuse, ranking = [], preview = false, history = {}, log = () => {} }) {
  const since = performance.now()
  if (preview !== (lease.preview === true) || (preview && (!supportsLatency(lease) || current))) {
    throw relayError('invalid_preview', 409)
  }
  const automatic = supportsLatency(lease) && !preferred
  const hubOnly = lease.hub_only || preferred === 'hub'
  const hasFrp = !hubOnly && Boolean(stcp || peer.endpoint)
  const cooling = hasFrp && history.retryAt > Date.now()
  let reason = cooling ? 'cooldown' : undefined
  function recordFrpFailure(code) {
    reason = code
    history.failures = (history.failures || 0) + 1
    if (history.failures >= 2) history.retryAt = Date.now() + 30000
  }
  const prefer = hasFrp && !cooling ? 'frp' : 'hub'
  const standby = hasFrp ? (cooling ? 'frp' : 'hub') : null
  async function prepare(route, pathSignal) {
    const fields = { route, leaseId: lease.lease_id }
    if (route !== 'probe') log('route.start', fields)
    let raw, timer
    try {
      if (route === 'xtcp') raw = await xtcp(pathSignal)
      else if (peerPaths.includes(route)) raw = await probes.connect(route, pathSignal)
      else if (route === 'frp' && stcp) raw = await stcp(pathSignal)
      else if (route === 'frp') {
        const address = new URL('tcp://' + peer.endpoint)
        raw = connect({ host: address.hostname.replace(/^\[|\]$/g, ''), port: Number(address.port), signal: pathSignal })
        raw.on('error', () => {})
        timer = setTimeout(() => raw.destroy(relayError('frp_timeout')), 2500)
        await once(raw, 'connect', { signal: pathSignal })
      } else raw = await relay(pathSignal, route === 'probe')
      const cancelled = addAbortListener(pathSignal, () => raw.destroy())
      raw.once('close', () => cancelled[Symbol.dispose]())
      pathSignal.throwIfAborted()
      raw.setNoDelay?.(true)
      const secured = await relayClientTls(raw, peer.fingerprint, certificate)
      // XTCP may only report successful traversal after opening loopback.
      secured.pathInfo = raw.pathInfo
      return secured
    } catch (error) { raw?.destroy(); throw error }
    finally { clearTimeout(timer) }
  }
  async function admit(socket, proof = binding(lease), measured = false) {
    socket.write(measured ? proof : Buffer.concat([Buffer.from(lease.lease_id, 'ascii'), proof]))
    if ((await readBytes(socket, 1))[0] !== ACK) throw relayError('pair_handshake_failed')
  }
  function onFailure(route, error) {
    const failed = failureReason(error)
    onRouteFailure?.(route, failed)
    if (route === 'frp' && !preview) recordFrpFailure(failed)
    log('route.failed', { leaseId: lease.lease_id, route, reason: failed, elapsed: performance.now() - since })
  }
  let result, probes
  if (!preview && preferred && !hubOnly && (preferred === 'frp' ? !hasFrp : !lease.paths)) {
    log('route.skipped', { leaseId: lease.lease_id, route: preferred, reason: 'unsupported' })
    log('route.fallback', { leaseId: lease.lease_id, route: preferred, elapsed: performance.now() - since })
  }
  if (preview || (lease.paths === true && !hubOnly && preferred !== 'frp')) {
    probes = createProbes(async pathSignal => {
      let socket
      try {
        socket = await prepare('probe', pathSignal)
        await admit(socket, probeBinding(binding(lease)))
        log('paths.ready', { leaseId: lease.lease_id, elapsed: performance.now() - since })
        return socket
      } catch (error) {
        socket?.destroy()
        if (!pathSignal.aborted) log('paths.failed', { leaseId: lease.lease_id, reason: failureReason(error) })
        throw error
      }
    })
    const candidates = [...peerPaths, ...(xtcp ? ['xtcp'] : [])]
    const routes = preferred && !preview ? candidates.filter(route => route === preferred) : candidates
    const cached = automatic && !preview && reuse
    if (!routes.length) log('route.skipped', { leaseId: lease.lease_id, route: preferred, reason: 'unsupported' })
    try {
      if (automatic || preview) {
        const all = hubOnly ? ['hub'] : [...routes, ...(hasFrp ? ['frp'] : []), 'hub']
        if (cached) {
          // Startup time doesn't predict RTT. Give the measured winner its
          // full preparation window, falling back immediately on failure.
          const route = all.includes(cached) ? cached : 'hub'
          result = await reuseCarrier({ route, ranking, all, signal, prepare, onFailure })
          if (current && result) {
            const next = pathInfo(result.route, result.socket.pathInfo)
            const active = pathInfo(current.route, current.pathInfo)
            // A failed promotion must not evict a healthy carrier for a
            // worse path or reopen the same relayed channel.
            if (pathCost(next) > pathCost(active) ||
                (result.route === current.route && next.path_kind === active.path_kind)) {
              result.socket.destroy()
              return
            }
          }
          if (!result) {
            if (current) return
            if (route === 'hub' && !hasFrp) throw relayError('relay_unavailable')
            const backup = route === 'hub' ? 'frp' : 'hub'
            log('route.fallback', { leaseId: lease.lease_id, route, elapsed: performance.now() - since })
            result = { route: backup, socket: await prepare(backup, signal) }
          }
        } else {
          const proof = binding(lease)
          result = await fastestCarrier({ routes: all, current, signal, prepare, onFailure, preview,
            measure: socket => measureLatency(socket, lease.lease_id, proof, lease.rtt_samples),
            onMeasure(route, rtt, info) {
              log('route.measured', { leaseId: lease.lease_id, route, rtt, path_kind: info.path_kind,
                rtt_samples: info.rtt_samples, rtt_spread_ms: info.rtt_spread_ms })
              onMeasure?.(route, rtt, info)
            } })
          if (preview) return
          if (current && !result?.socket) {
            if (result) history.rtt = result.rtt
            return
          }
          if (!result) {
            log('route.fallback', { leaseId: lease.lease_id, elapsed: performance.now() - since })
            result = { route: 'hub', socket: await prepare('hub', signal) }
          }
        }
      } else {
        result = await tryPeerPaths({ routes, prepare, signal, onFailure, timeout: preferred ? 9000 : 2800 })
      }
      if (result) {
        try { signal.throwIfAborted(); await admit(result.socket, binding(lease), result.rtt !== undefined); signal.throwIfAborted() }
        catch (error) { result.socket.destroy(); throw error }
      } else {
        log('route.fallback', { leaseId: lease.lease_id, route: preferred, elapsed: performance.now() - since })
      }
    } finally { probes.close() }
  }
  result ??= await selectCarrier({ prefer, standby, signal, headStart: cooling || stcp ? 1200 : 350,
    prepare, admit, onFailure })
  if (result.route === 'frp') {
    history.failures = 0
    history.retryAt = 0
    reason = undefined
  } else if (result.route !== 'hub' || automatic) {
    reason = undefined
  } else if (hasFrp && !reason) {
    recordFrpFailure('frp_slow')
  }
  const elapsed = Math.round(performance.now() - since)
  if (current && !current.replace(result.socket)) return
  Object.assign(history, { lastRoute: result.route, elapsed, rtt: result.rtt, reason })
  const info = pathInfo(result.route, result.socket.pathInfo)
  log('route.selected', { leaseId: lease.lease_id, route: result.route, path_kind: info.path_kind,
    elapsed, rtt: result.rtt, reason, failures: history.failures })
  onRoute?.(result.route, result.socket, info)
  return result.socket
}
