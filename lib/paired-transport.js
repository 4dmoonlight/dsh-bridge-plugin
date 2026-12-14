// TLS 1.3 with mutually pinned device certificates. The fixed-size lease preface
// and admission byte are inside TLS. Browser bytes start only after admission.
import { connect, createServer } from 'node:net'
import { addAbortListener, once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { HELLO_SIZE, offerBinding, openLanOffer, readBytes, readOffer } from './lan-offer.js'
import { failureReason } from './connection-log.js'
import { createHash } from 'node:crypto'
import { acceptMux } from './relay-mux.js'
import { relayClientTls, relayServerTls, peerFingerprint, relayError } from './relay-transport.js'
import { createProbes, peerPaths, probeBinding, serveProbes } from './peer-paths.js'
import { fastestCarrier, latencyBinding, measureLatency, serveLatency } from './route-latency.js'

const LEASE = /^[a-zA-Z0-9_-]{32}$/
const ACK = 1
const MAX_PENDING = 24

// Bind the Google-authorized connection to the viewer's local authority and
// browser grant. A forged Hub control frame cannot substitute another grant.
function binding(info) {
  return createHash('sha256').update(JSON.stringify([info.lease_id, info.authority, info.grant_hash, info.expires_at])).digest()
}

export function createPairedHost({ certificate, peer, target, signal, addressFor, log = () => {} }) {
  const leases = new Map()
  const sockets = new Set()
  let activeStreams = 0
  const listeners = new Set()
  const closeLease = id => {
    const lease = leases.get(id)
    if (!lease) return
    leases.delete(id)
    clearTimeout(lease.timer)
    lease.offer?.close()
    lease.probe?.destroy()
    for (const socket of lease.carriers) socket.destroy()
    target.closeLease?.(id)
  }
  signal.addEventListener('abort', () => {
    for (const listener of listeners) listener.close()
    for (const id of leases.keys()) closeLease(id)
    for (const socket of sockets) socket.destroy()
  }, { once: true })

  async function accept(raw, expectedLease, route = expectedLease ? 'hub' : 'frp', offer, probe) {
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
          peer(lease.info.viewer_id)?.fingerprint !== fingerprint || offer && lease.offer !== offer ||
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
        serveProbes({ tls, lease, accept, signal, log, addressFor, certificate })
        return
      }
      if (addressFor && !lease.info.hub_only && route === 'hub' && expectedLease === id && header.subarray(32).equals(offerBinding(proof))) {
        const hello = await readBytes(tls, HELLO_SIZE)
        if (signal.aborted || leases.get(id) !== lease || peer(lease.info.viewer_id)?.fingerprint !== fingerprint ||
            lease.info.expires_at <= Date.now()) throw relayError('device_not_paired', 403)
        const reply = await openLanOffer({ lease, hello, certificate, addressFor, accept, signal })
        tls.end(reply)
        return
      }
      let presented = header.subarray(32)
      if (lease.info.latency && lease.info.paths && !lease.info.hub_only && presented.equals(latencyBinding(proof))) {
        measuring = true
        presented = await serveLatency(tls)
        measuring = false
        if (signal.aborted || leases.get(id) !== lease || lease.info.expires_at <= Date.now() ||
            peer(lease.info.viewer_id)?.fingerprint !== fingerprint || offer && lease.offer !== offer ||
            probe && lease.probe !== probe) throw relayError('device_not_paired', 403)
      }
      if (!presented.equals(proof)) throw relayError('device_not_paired', 403)
      lease.offer?.close(raw)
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
      acceptMux(tls, stream => {
        if (signal.aborted || leases.get(id) !== lease || !lease.carriers.has(tls) ||
            (!lease.info.latency && lease.socket !== tls) || lease.info.expires_at <= Date.now() ||
            activeStreams >= MAX_PENDING) return stream.destroy()
        activeStreams++
        stream.once('close', () => { activeStreams-- })
        target.accept(lease.info, stream, route, { paired: true })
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
      if (!lease?.info.renewable || lease.info.expires_at <= Date.now() ||
          peer(lease.info.viewer_id)?.fingerprint !== lease.info.viewer_fingerprint ||
          !target.renew(id, expires)) return false
      clearTimeout(lease.timer)
      lease.info.expires_at = expires
      lease.timer = setTimeout(() => closeLease(id), expires - Date.now())
      lease.timer.unref()
      return true
    },
    add(info) {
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
    try {
      if (routes.length > 1 && !['lan', 'ipv6'].includes(route)) await delay(250, null, { signal: pathSignal })
      const aborted = new Promise((_, reject) => {
        addAbortListener(pathSignal, () => reject(pathSignal.reason))
      })
      const socket = await Promise.race([prepare(route, pathSignal), aborted])
      pathSignal.throwIfAborted()
      return { route, socket }
    } catch (error) {
      if (!pathSignal.aborted) onFailure(route, error)
      stop.abort()
      throw error
    }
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

export async function dialPaired({ peer, certificate, lease, relay, stcp, xtcp, vpn, preferred, signal, onRoute, current, reuse, history = {}, log = () => {} }) {
  const since = performance.now()
  const automatic = lease.paths === true && lease.latency === true && !lease.hub_only && !preferred
  const hasFrp = !lease.hub_only && Boolean(stcp || peer.endpoint)
  const cooling = !vpn && hasFrp && history.retryAt > Date.now()
  let reason = cooling ? 'cooldown' : undefined
  let vpnFallback
  function recordFrpFailure(code) {
    reason = code
    history.failures = (history.failures || 0) + 1
    if (history.failures >= 2) history.retryAt = Date.now() + 30000
  }
  const prefer = hasFrp && !cooling ? 'frp' : 'hub'
  const standby = hasFrp ? (cooling ? 'frp' : 'hub') : null
  async function prepare(route, pathSignal) {
    const fields = { route, leaseId: lease.lease_id }
    if (route !== 'probe' && route !== 'hub-control') log('route.start', fields)
    let raw, timer
    try {
      if (route === 'vpn') {
        raw = await vpn(pathSignal, async hello => {
          if (automatic) return probes.vpnOffer(hello, pathSignal)
          const control = await prepare('hub-control', pathSignal)
          try {
            control.write(Buffer.concat([Buffer.from(lease.lease_id, 'ascii'), offerBinding(binding(lease)), hello]))
            return await readOffer(control)
          } finally { control.destroy() }
        })
      } else if (route === 'xtcp') raw = await xtcp(pathSignal)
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
      return await relayClientTls(raw, peer.fingerprint, certificate)
    } catch (error) { raw?.destroy(); throw error }
    finally { clearTimeout(timer) }
  }
  async function admit(socket, proof = binding(lease), measured = false) {
    socket.write(measured ? proof : Buffer.concat([Buffer.from(lease.lease_id, 'ascii'), proof]))
    if ((await readBytes(socket, 1))[0] !== ACK) throw relayError('pair_handshake_failed')
  }
  function onFailure(route, error) {
    const failed = failureReason(error)
    if (route === 'frp') recordFrpFailure(failed)
    log('route.failed', { leaseId: lease.lease_id, route, reason: failed, elapsed: performance.now() - since })
  }
  let result, probes
  if (vpn && !lease.hub_only && !preferred && !automatic) {
    const stop = new AbortController()
    const path = AbortSignal.any([signal, stop.signal])
    const timeout = setTimeout(() => stop.abort(), 4500)
    let socket
    try { socket = await prepare('vpn', path) }
    catch (err) {
      onFailure('vpn', err)
      const failed = failureReason(err)
      vpnFallback = failed.startsWith('vpn_') ? failed : 'vpn_unavailable'
    }
    finally { clearTimeout(timeout) }
    signal.throwIfAborted()
    if (socket) {
      // Once a lease preface is sent, a lost acknowledgement is ambiguous.
      try { await admit(socket); signal.throwIfAborted() }
      catch (err) { socket.destroy(); onFailure('vpn', err); throw err }
      result = { route: 'vpn', socket }
    }
  }
  if (preferred && !lease.hub_only && (preferred === 'frp' ? !hasFrp : !lease.paths)) {
    log('route.skipped', { leaseId: lease.lease_id, route: preferred, reason: 'unsupported' })
    log('route.fallback', { leaseId: lease.lease_id, route: preferred, elapsed: performance.now() - since })
  }
  if (!result && lease.paths === true && !lease.hub_only && preferred !== 'frp') {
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
    const routes = preferred ? candidates.filter(route => route === preferred) : candidates
    if (!routes.length) log('route.skipped', { leaseId: lease.lease_id, route: preferred, reason: 'unsupported' })
    try {
      if (automatic) {
        const all = [...routes, ...(vpn ? ['vpn'] : []), ...(hasFrp ? ['frp'] : []), 'hub']
        if (reuse) {
          // Reconnect during the minimum interval without starting another scan.
          const route = all.includes(reuse) ? reuse : 'hub'
          const stop = new AbortController()
          const timeout = setTimeout(() => stop.abort(), 4500)
          try { result = { route, socket: await prepare(route, AbortSignal.any([signal, stop.signal])) } }
          catch (error) {
            signal.throwIfAborted()
            onFailure(route, error)
            if (route === 'hub') throw error
            result = { route: 'hub', socket: await prepare('hub', signal) }
          } finally { clearTimeout(timeout) }
        } else {
          const proof = binding(lease)
          result = await fastestCarrier({ routes: all, current, signal, prepare, onFailure,
            measure: socket => measureLatency(socket, lease.lease_id, proof),
            onMeasure: (route, rtt) => log('route.measured', { leaseId: lease.lease_id, route, rtt }) })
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
  } else if (hasFrp && !reason && !vpnFallback) {
    recordFrpFailure('frp_slow')
  }
  reason = vpnFallback || reason
  const elapsed = Math.round(performance.now() - since)
  if (current && !current.replace(result.socket)) return
  Object.assign(history, { lastRoute: result.route, elapsed, rtt: result.rtt, reason })
  log('route.selected', { leaseId: lease.lease_id, route: result.route, elapsed, rtt: result.rtt, reason, failures: history.failures })
  onRoute?.(result.route, result.socket)
  return result.socket
}
