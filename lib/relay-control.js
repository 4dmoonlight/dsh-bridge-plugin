import { createHash, randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { failureReason, connectionId } from './connection-log.js'
import { setMaxListeners } from 'node:events'
import { createServer } from 'node:net'
import { connectRelayStream, createRelayCertificate, registerRelayHost, relayClientTls, relayError, relayServerTls } from './relay-transport.js'
import { acceptMux, createMuxClient } from './relay-mux.js'
import { startStcpHost, connectStcp } from './stcp.js'
import { createPairedHost, dialPaired } from './paired-transport.js'
import { createRelayTarget } from './relay-target.js'
import { prepareHelpers } from './transport-helper.js'
import { createRouteSurvey } from './route-survey.js'
import { createRouteSchedule } from './route-schedule.js'
import { createViewTraffic } from './traffic.js'

const ID = /^[A-Za-z0-9_-]{20,100}$/
const FINGERPRINT = /^[a-f0-9]{64}$/
const HASH = /^[A-Za-z0-9_-]{43}$/
const MAX_LEASE_MS = 30 * 60 * 1000
const MAX_CONNECTIONS = 12
const MAX_VIEWS = 6
const MAX_INCOMING = 24
const BIND_HOST = '127.0.0.1'
const IDLE_VIEW_MS = 60_000
const LOCAL_ENTRY = '/dsh-relay-enter'

function validExpiry(expires) {
  const now = Date.now()
  return Number.isSafeInteger(expires) && expires > now && expires <= now + MAX_LEASE_MS + 60_000
}

function validLease(frame) {
  return typeof frame.lease_id === 'string' && ID.test(frame.lease_id) && typeof frame.authority === 'string' &&
    /^[a-f0-9]{32}\.dsh-relay\.localhost:[1-9]\d{0,4}$/.test(frame.authority) &&
    Number(frame.authority.split(':')[1]) <= 65535 &&
    typeof frame.grant_hash === 'string' && HASH.test(frame.grant_hash) && validExpiry(frame.expires_at)
}

function validIncoming(frame) {
  return frame.type === 'incoming' && typeof frame.connection_id === 'string' && ID.test(frame.connection_id) && validLease(frame)
}

export function createRelayController(ctx, pairing, updater) {
  let control = null
  let closed = false
  const views = new Set()
  const histories = new Map()
  const log = pairing?.log || (() => {})
  let generation = 0

  function routeHistory(peer) {
    let network = ''
    try {
      network = Object.values(networkInterfaces()).flat().filter(a => a && !a.internal)
        .map(a => a.address).sort().join(',')
    } catch { /* The timed cooldown still expires if the OS cannot enumerate interfaces. */ }
    const key = JSON.stringify([peer.fingerprint, peer.endpoint, network])
    let state = histories.get(peer.device_id)
    if (state?.key !== key) {
      if (histories.size >= 128) histories.delete(histories.keys().next().value)
      state?.survey.invalidate()
      state = { key, failures: 0, survey: state?.survey || createRouteSurvey() }
      histories.set(peer.device_id, state)
    }
    return state
  }

  function disable() {
    const current = control
    control = null
    if (!current) return
    stopConnection(current)
    if (current.timer) clearTimeout(current.timer)
  }

  function stopConnection(current) {
    current.ready = false
    current.target?.close()
    current.target = null
    current.pairedHost = null
    const abort = current.abort
    current.abort = null
    abort?.abort()
  }

  async function acceptIncoming(current, abort, certificate, frame) {
    if (control !== current || abort.signal.aborted || !current.target || current.incoming >= MAX_INCOMING) return
    current.incoming++
    let raw, socket
    try {
      raw = await connectRelayStream(current.identity.hub, {
        type: 'join', token: current.identity.token, connection_id: frame.connection_id, ...(frame.mux === true && { mux: true }),
      }, abort.signal)
      if (pairing && frame.portal !== true) {
        if (frame.mux !== true || !current.pairedHost) throw relayError('paired_plugin_required')
        await current.pairedHost.accept(raw, frame.lease_id, frame.probe === true ? 'probe' : 'hub')
        current.incoming--
        return
      }
      if (pairing && !current.portalAccess) throw relayError('portal_not_enabled')
      socket = await relayServerTls(raw, certificate)
      if (control !== current || abort.signal.aborted || !current.target) throw relayError('relay_closed')
      const route = frame.portal === true ? 'portal' : 'hub'
      if (frame.mux === true) {
        acceptMux(socket, stream => {
          if (control !== current || abort.signal.aborted || current.incoming >= MAX_INCOMING) return stream.destroy()
          current.incoming++
          stream.once('close', () => { current.incoming-- })
          current.target.accept(frame, stream, route)
        })
      } else current.target.accept(frame, socket, route)
      if (!socket.destroyed) {
        socket.once('close', () => { current.incoming-- })
        return
      }
    } catch {
      raw?.destroy()
      socket?.destroy()
    }
    current.incoming--
  }

  function ensureLoopback() {
    const local = new URL(ctx.webServer.getOrigin())
    if (!['127.0.0.1', '[::1]'].includes(local.hostname)) throw relayError('relay_requires_loopback', 409)
  }

  async function connectControl(current) {
    if (control !== current) return
    current.timer = null
    const abort = new AbortController()
    setMaxListeners(MAX_INCOMING + 2, abort.signal)
    current.abort = abort
    const retry = (error) => {
      if (control !== current || current.abort !== abort) return
      stopConnection(current)
      current.registration = null
      current.reconnecting = true
      current.delay = Math.min(30000, current.delay * 2)
      log('host.retry', { reason: failureReason(error), retryMs: current.delay })
      current.timer = setTimeout(() => { void connectControl(current) }, current.delay)
      current.timer.unref?.()
    }
    try {
      ensureLoopback()
      if (typeof WebSocket !== 'function') throw relayError('relay_not_supported', 503)
      const certificate = await (current.certificate ??= (pairing ? pairing.certificate(current.identity) : createRelayCertificate()).catch(error => {
        current.certificate = null
        throw error
      }))
      if (control !== current || abort.signal.aborted) return
      current.target = createRelayTarget(ctx, updater)
      current.error = null
      let registration
      if (pairing) {
        registration = current.registration ?? await pairing.enroll?.(current.identity, certificate.fingerprint)
        if (control !== current || abort.signal.aborted) return
        current.registration = registration
        if (registration?.paths) prepareHelpers(log)
        current.pairedHost = createPairedHost({ certificate, peer: pairing.peer, target: current.target, signal: abort.signal, log })
        if (registration?.stcp) {
          try {
            const port = await current.pairedHost.listen(0)
            const xtcpPort = registration.stcp.xtcp_secret && await current.pairedHost.listen(0, 'xtcp')
            abort.signal.throwIfAborted()
            startStcpHost(registration.stcp, port, abort.signal, (error, retryMs) => {
              current.error = 'frp_client_unavailable'
              log('frp.host_retry', { route: 'frp', reason: error ? failureReason(error) : 'closed', retryMs })
            }, xtcpPort)
          } catch (error) {
            if (abort.signal.aborted) return
            current.error = 'frp_listener_unavailable'
            log('frp.listener_failed', { route: 'frp', reason: failureReason(error) })
          }
          if (control !== current || abort.signal.aborted) return
        }
      }
      await registerRelayHost(current.identity.hub, current.identity.token, certificate.fingerprint, {
        portalAccess: current.portalAccess, paired: Boolean(pairing), stcp: Boolean(registration?.stcp), accountEvents: registration?.enrolled === true,
        leaseRenewal: registration?.lease_renewal === true,
        paths: registration?.paths === true,
        latency: registration?.latency === true,
        rttSamples: registration?.rtt_samples,
        signal: abort.signal,
        onFrame(frame, ws) {
          if (control !== current || abort.signal.aborted) return
          if (registration?.enrolled && frame.type === 'device_enrolled') {
            log('device.enrolled')
            pairing.notifyEnrollment?.()
            return
          }
          if (pairing && frame.type === 'paired_lease' && validLease(frame) && typeof frame.viewer_id === 'string') {
            if (!registration?.enrolled || !frame.viewer_fingerprint) return
            try { pairing.trust(current.identity, frame.viewer_id, frame.viewer_fingerprint) }
            catch { return }
            current.pairedHost.add(frame)
            return
          }
          if (pairing && frame.type === 'paired_close' && ID.test(frame.lease_id)) {
            current.pairedHost.closeLease(frame.lease_id)
            return
          }
          if (pairing && frame.type === 'paired_renew' && ID.test(frame.lease_id) && validExpiry(frame.expires_at)) {
            const accepted = current.pairedHost.renew(frame.lease_id, frame.expires_at)
            ws.send(JSON.stringify({ type: 'paired_renew_ack', lease_id: frame.lease_id, expires_at: frame.expires_at, accepted }))
            return
          }
          if (!validIncoming(frame)) throw relayError('relay_protocol_error')
          void acceptIncoming(current, abort, certificate, frame)
        },
        onClose(error) {
          if (control !== current || abort.signal.aborted) return
          if (error.message === 'device_revoked') { pairing?.forgetRevoked(current.identity); return }
          if (error.message === 'host_replaced') { if (control === current) disable(); return }
          current.error = error.message
          retry(error)
        },
      })
      if (control !== current || abort.signal.aborted) return
      if (current.reconnecting) {
        for (const history of histories.values()) { history.retryAt = 0; history.failures = 0 }
        current.reconnecting = false
      }
      log('host.ready')
      current.ready = true
      current.delay = 1000
    } catch (err) {
      if (control !== current || abort.signal.aborted) return
      if (err.status === 401 && err.message === 'unauthorized') { pairing?.forgetRevoked(current.identity); return }
      current.error = err?.message || 'relay_unavailable'
      retry(err)
    }
  }

  function startControl(identity, portalAccess) {
    // Permission is immutable for a registration. Destroy local leases and
    // abort its streams before trying to connect the replacement generation.
    const registration = hasControlIdentity(identity) && control.ready ? control.registration : null
    disable()
    control = { identity, portalAccess, registration, abort: null, target: null, certificate: null, delay: 1000, timer: null, ready: false, incoming: 0, error: null }
    void connectControl(control)
  }

  function hasControlIdentity(identity) {
    return control?.identity.hub === identity.hub && control.identity.token === identity.token
  }

  function enable(identity) {
    if (closed) throw relayError('relay_closed')
    if (hasControlIdentity(identity)) return
    if (control) signOut()
    startControl(identity, false)
  }

  function signOut() {
    disable()
    for (const release of views) release()
    for (const history of histories.values()) history.survey.invalidate()
    histories.clear()
    generation++
  }

  function setPortalAccess(identity, enabled) {
    if (!hasControlIdentity(identity)) {
      if (enabled) throw relayError('relay_not_ready', 409)
      if (control?.portalAccess) disable()
      return
    }
    if (control.portalAccess !== enabled) startControl(identity, enabled)
  }

  // A preview and a real view use identical TLS and route negotiation.
  // Only the latter generates a browser grant, listener or application mux.
  function pairedPaths(identity, peer, lease) {
    return {
      peer: { device_id: peer.device_id, fingerprint: peer.fingerprint },
      lease,
      relay: (signal, probe) => connectRelayStream(identity.hub, {
        type: 'viewer', token: identity.token, lease_id: lease.lease_id, mux: true, ...(probe && { probe: true }),
      }, signal),
      stcp: lease.stcp && (s => connectStcp(lease.stcp, s)),
      xtcp: lease.stcp?.xtcp_secret && (s => connectStcp(lease.stcp, s, true)),
    }
  }

  async function preview(identity, deviceId, requestPreview, closeLease, ping) {
    const peer = pairing.peer(deviceId)
    if (closed || !peer) throw relayError('device_not_paired', 403)
    const { survey } = routeHistory(peer)
    const scan = survey.begin()
    if (!scan) {
      await survey.pending
      return survey.snapshot()
    }
    const signal = AbortSignal.any([scan.signal, AbortSignal.timeout(12_000)])
    let lease, legacy = !requestPreview, attempted = false
    try {
      if (requestPreview) {
        try { lease = await requestPreview(signal) }
        catch (error) {
          if (error.message !== 'preview_unsupported' || !ping) throw error
          legacy = true
        }
      }
      signal.throwIfAborted()
      if (legacy) {
        const start = performance.now()
        const ack = await ping(AbortSignal.any([signal, AbortSignal.timeout(4500)]))
        if (ack?.ok === true && !signal.aborted) scan.onMeasure('hub', performance.now() - start)
        else scan.onRouteFailure('hub', 'unavailable')
      } else {
        if (!lease || lease.preview !== true || lease.paired !== true || lease.mux !== true ||
            lease.paths !== true || lease.latency !== true || lease.hub_only !== false || lease.renewable ||
            !validLease(lease) || lease.lease_id.length !== 32 || lease.account_fingerprint !== peer.fingerprint ||
            lease.fingerprint !== peer.fingerprint || pairing.peer(deviceId)?.fingerprint !== peer.fingerprint) {
          throw relayError('invalid_hub_response')
        }
        const certificate = await pairing.certificate(identity)
        signal.throwIfAborted()
        attempted = true
        await dialPaired({ ...pairedPaths(identity, peer, lease), certificate, signal, preview: true,
          onMeasure: scan.onMeasure, onRouteFailure: scan.onRouteFailure,
          log(event, fields) { if (!signal.aborted) log(event, fields) } })
      }
    } catch (error) {
      // Missing candidates must not prevent an explicit connection attempt.
      if (legacy) scan.onRouteFailure('hub', error?.name === 'TimeoutError' ? 'timeout' : failureReason(error))
    } finally {
      if (lease?.preview === true && typeof lease.lease_id === 'string' && ID.test(lease.lease_id)) {
        void closeLease({ lease_id: lease.lease_id }).catch(() => {})
      }
      scan.finish({ ping: legacy, attempted })
    }
    return survey.snapshot()
  }

  async function open(identity, deviceId, requestLease, closeLease, renewLease, preferred) {
    if (closed) throw relayError('relay_closed')
    // Final accounting runs synchronously at release. Ignore late socket
    // callbacks after this login's reporter has been replaced.
    const login = generation
    const viewLog = (event, fields) => { if (login === generation) log(event, fields) }
    let peer = pairing?.peer(deviceId)
    if (pairing && !peer && !pairing.trust) throw relayError('device_not_paired', 403)
    if (views.size >= MAX_VIEWS) {
      const idle = [...views].find(view => view.isIdle())
      if (!idle) throw relayError('relay_view_limit', 429)
      await idle()
      if (closed || login !== generation) throw relayError('relay_closed')
      if (views.size >= MAX_VIEWS) throw relayError('relay_view_limit', 429)
    }
    const controller = new AbortController()
    const started = performance.now()
    setMaxListeners(MAX_CONNECTIONS + 2, controller.signal)
    const sockets = new Set()
    let lease, mux, traffic, timer, idleTimer, renewTimer, expiresAt, renewAt, renewing = false, destroyed = false
    function scheduleExpiry(expires) {
      expiresAt = expires
      const remaining = expiresAt - Date.now()
      clearTimeout(timer)
      timer = setTimeout(release, Math.min(MAX_LEASE_MS, Math.max(0, remaining)))
      timer.unref()
      // Leave room for a slow Hub request or a transient outage before the hard deadline.
      renewAt = expiresAt - Math.min(5 * 60_000, remaining / 3)
      scheduleRenewal()
    }
    function scheduleRenewal() {
      if (destroyed || renewing || renewTimer || !sockets.size || !pairing || !lease?.renewable || !renewLease) return
      renewTimer = setTimeout(renew, Math.max(0, renewAt - Date.now()))
      renewTimer.unref()
    }
    async function renew() {
      renewTimer = null
      if (destroyed || !sockets.size || Date.now() >= expiresAt) return
      renewing = true
      try {
        if (pairing.peer(deviceId)?.fingerprint !== peer.fingerprint) return release()
        const next = await renewLease({ lease_id: lease.lease_id, expires_at: expiresAt })
        if (destroyed) return
        if (Date.now() >= expiresAt || next?.lease_id !== lease.lease_id || !validExpiry(next.expires_at) || next.expires_at <= expiresAt) return release()
        scheduleExpiry(next.expires_at)
        log('view.renewed', { leaseId: lease.lease_id })
      } catch (error) {
        if (destroyed) return
        log('view.renew_failed', { leaseId: lease.lease_id, reason: failureReason(error) })
        if ([401, 403, 404].includes(error.status) || error.message === 'lease_changed') return release()
        renewAt = Date.now() + Math.min(10_000, Math.max(100, (expiresAt - Date.now()) / 3))
      } finally {
        renewing = false
        scheduleRenewal()
      }
    }
    function idleCheck() {
      if (destroyed || !lease || sockets.size) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(release, IDLE_VIEW_MS)
      idleTimer.unref?.()
    }
    function acceptBrowser(source) {
      source.on('error', () => {})
      if (!lease || controller.signal.aborted || Date.now() >= expiresAt || sockets.size >= MAX_CONNECTIONS) {
        source.destroy()
        return
      }
      sockets.add(source)
      scheduleRenewal()
      clearTimeout(idleTimer)
      source.setNoDelay(true)
      const session = new AbortController()
      const abort = () => session.abort()
      controller.signal.addEventListener('abort', abort, { once: true })
      source.once('close', () => {
        sockets.delete(source)
        idleCheck()
        controller.signal.removeEventListener('abort', abort)
        abort()
      })
      void (async () => {
        let raw, secured
        try {
          let route
          if (mux) secured = await mux.open(session.signal, stream => {
            const carrier = release.carrier
            if (!carrier) return
            route = carrier.route
            // Manual paths may have no probe result or heartbeat. Observe
            // the already-required CONNECT response without sending a ping.
            if (carrier.rtt === undefined) {
              const start = performance.now()
              stream.once('response', headers => {
                if (headers[':status'] === 200) carrier.rtt = performance.now() - start
              })
            }
          })
          else {
            raw = await connectRelayStream(identity.hub, { type: 'viewer', token: identity.token, lease_id: lease.lease_id }, session.signal)
            secured = await relayClientTls(raw, lease.fingerprint)
          }
          if (session.signal.aborted) throw relayError('relay_closed')
          secured.once('close', () => source.destroy())
          secured.pipe(source)
          source.pipe(secured)
          if (route) traffic.track(route, source, secured)
        } catch {
          raw?.destroy()
          secured?.destroy()
          if (!source.destroyed) source.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        }
      })()
    }
    const server4 = createServer({ pauseOnConnect: true }, acceptBrowser)
    const server6 = createServer({ pauseOnConnect: true }, acceptBrowser)
    async function listen(server, host, port) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host, port, exclusive: true, ipv6Only: host === '::1' }, () => {
          server.off('error', reject)
          server.on('error', () => release())
          server.unref()
          if (destroyed) { server.close(); reject(relayError('relay_closed')) }
          else resolve()
        })
      })
    }
    function release() {
      if (destroyed) return
      destroyed = true
      views.delete(release)
      clearTimeout(timer)
      clearTimeout(renewTimer)
      clearTimeout(idleTimer)
      const history = histories.get(deviceId)
      if (history && release.diagnostics) history.lastSession = release.diagnostics()
      traffic?.close()
      controller.abort()
      mux?.close()
      for (const listener of [server4, server6]) if (listener.listening) listener.close()
      for (const socket of sockets) socket.destroy()
      return lease ? closeLease({ lease_id: lease.lease_id }).catch(() => {}) : undefined
    }
    release.deviceId = deviceId
    release.isIdle = () => Boolean(lease) && sockets.size === 0
    views.add(release)
    try {
      await listen(server4, BIND_HOST, 0)
      const { port } = server4.address()
      try { await listen(server6, '::1', port) }
      catch (err) { if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(err?.code)) throw err }
      // Cookies do not distinguish ports. A new localhost hostname prevents
      // unrelated local services and other relay windows sharing browser cookies.
      const authority = randomBytes(16).toString('hex') + '.dsh-relay.localhost:' + port
      const grant = randomBytes(32)
      const hash = createHash('sha256').update(grant).digest('base64url')
      const certificate = pairing && await pairing.certificate(identity)
      const leaseStart = performance.now()
      const info = await requestLease({ device_id: deviceId, authority, grant_hash: hash, ...(pairing && { paired: true }) })
      if ((closed || destroyed) && typeof info?.lease_id === 'string' && ID.test(info.lease_id)) {
        void closeLease({ lease_id: info.lease_id }).catch(() => {})
        throw relayError('relay_closed')
      }
      if (typeof info?.lease_id !== 'string' || !ID.test(info.lease_id) ||
          typeof info.fingerprint !== 'string' || !FINGERPRINT.test(info.fingerprint) || !validExpiry(info.expires_at)) {
        throw relayError('invalid_hub_response')
      }
      lease = { ...info, authority, grant_hash: hash }
      viewLog('view.lease_received', { leaseId: lease.lease_id, elapsed: performance.now() - leaseStart })
      if (pairing && (info.paired !== true || info.mux !== true || !/^[a-zA-Z0-9_-]{32}$/.test(info.lease_id))) {
        throw relayError('paired_plugin_required', 409)
      }
      if (pairing) {
        if (!info.account_fingerprint) throw relayError('paired_plugin_required', 409)
        peer = pairing.trust(identity, deviceId, info.account_fingerprint)
        traffic = createViewTraffic(lease.lease_id, viewLog)
      }
      let schedule, scheduledDial = false, lastRoute
      const dial = async (signal, current) => {
        if (!pairing) return relayClientTls(await connectRelayStream(identity.hub, {
          type: 'viewer', token: identity.token, lease_id: lease.lease_id, mux: true,
        }, signal), lease.fingerprint)
        const history = routeHistory(peer)
        if (current && current.networkKey !== history.key) {
          current.networkKey = history.key
          current.pendingSwitch = undefined
        }
        let reuse, scan
        if (schedule) {
          if (!current && !scheduledDial && !schedule.claim()) reuse = lastRoute || 'hub'
          if (!current) scheduledDial = false
          if (!reuse) {
            // A click during the panel comparison shares its results. Multiple
            // views also respect the same minimum gap for this destination.
            await history.survey.pending
            signal.throwIfAborted()
            scan = history.survey.begin(true)
            if (!scan) {
              const winner = history.survey.winner()
              if (current) {
                // A shared survey cannot establish this view's live RTT.
                if (!winner || winner.route !== current.route || winner.path_kind !== current.pathInfo.path_kind ||
                    current.pendingSwitch) schedule.unstable()
                return
              }
              reuse = winner?.route || lastRoute || 'hub'
            }
          }
        }
        try {
          return await dialPaired({ ...pairedPaths(identity, peer, lease), certificate, preferred, signal, history,
            log: viewLog, current, reuse, ranking: reuse ? history.survey.ranked() : [],
            onMeasure: scan?.onMeasure, onRouteFailure: scan?.onRouteFailure,
            onRoute(route, socket, pathInfo) {
              lastRoute = route
              const winner = reuse && history.survey.winner()
              const initial = winner?.route === route && winner.path_kind === pathInfo.path_kind ? winner.rtt_ms : undefined
              const carrier = {
                route, socket, pathInfo, rtt: history.rtt ?? initial, networkKey: history.key,
                measure: () => mux.measure({ fresh: true, samples: lease.rtt_samples === 3 ? 3 : 2 }),
                recheck: () => schedule?.unstable(),
                replace(next) {
                  if (release.carrier === carrier) return mux.replace(next)
                  next.destroy()
                  return false
                },
              }
              release.carrier = carrier
              const stats = { last_route: route, elapsed_ms: history.elapsed, fallback_reason: history.reason,
                connection_id: connectionId(lease.lease_id) }
              release.diagnostics = () => {
                const rtt = mux.latency() ?? carrier.rtt
                return { ...stats, ...carrier.pathInfo, ...traffic.snapshot(), ...(Number.isFinite(rtt) && { rtt_ms: Math.max(1, Math.round(rtt)) }) }
              }
              socket.once('close', () => {
                viewLog('route.closed', { leaseId: lease.lease_id, route })
                if (release.carrier === carrier) release.carrier = null
              })
            },
          })
        } finally { scan?.finish() }
      }
      if (pairing && info.paths === true && info.latency === true && !info.hub_only && !preferred) {
        schedule = createRouteSchedule({ signal: controller.signal, async check() {
          if (!mux.connected()) {
            scheduledDial = true
            try {
              await mux.ready()
              // An existing single-route reconnect may already have owned
              // the dial. In that case this round still needs its comparison.
              if (!scheduledDial) return
            } finally { scheduledDial = false }
          }
          const active = release.carrier
          if (!active) return
          const stop = new AbortController()
          const cancel = () => stop.abort()
          active.socket.once('close', cancel)
          try {
            await dial(AbortSignal.any([controller.signal, stop.signal]), active)
          } finally { active.socket.off('close', cancel) }
        } })
      }
      if (lease.mux === true) mux = createMuxClient(dial, { onUnstable: schedule?.unstable })
      scheduleExpiry(lease.expires_at)
      if (pairing) await mux.ready()
      controller.signal.throwIfAborted()
      idleCheck()
      log('view.opened', { leaseId: lease.lease_id, elapsed: performance.now() - started, route: release.carrier?.route })
      return { entry_url: 'http://' + authority + LOCAL_ENTRY + '#' + grant.toString('base64url') }
    } catch (err) {
      viewLog('view.failed', { leaseId: lease?.lease_id, reason: failureReason(err), elapsed: performance.now() - started, status: err?.status })
      release()
      throw err
    }
  }

  return {
    enable, setPortalAccess, open, preview,
    measurements(deviceId) {
      const peer = pairing?.peer(deviceId)
      return peer && routeHistory(peer).survey.snapshot()
    },
    invalidatePreview(deviceId) { histories.get(deviceId)?.survey.invalidate() },
    closeViews(deviceId) { for (const release of views) if (release.deviceId === deviceId) release() },
    signOut,
    route: deviceId => [...views].findLast(view => view.deviceId === deviceId && view.carrier)?.carrier.route,
    diagnostics(deviceId) {
      const active = [...views].filter(view => view.deviceId === deviceId && view.diagnostics)
      if (!active.length) return histories.get(deviceId)?.lastSession
      const latest = active.findLast(view => view.carrier) || active.at(-1)
      const result = latest.diagnostics()
      for (const view of active) {
        if (view === latest) continue
        const other = view.diagnostics()
        result.upload_bytes += other.upload_bytes
        result.download_bytes += other.download_bytes
      }
      return result
    },
    enabled: () => control !== null,
    ready: () => control?.ready === true,
    error: () => control?.error || null,
    close() {
      closed = true
      signOut()
    },
  }
}
