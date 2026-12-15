/** Google-bound discovery and automatic hosting for paired Macs. */
import { createHubClient } from './hub-client.js'
import { createGoogleWebLogin, GOOGLE_HANDOFF, serveGoogleHandoff } from './google-web.js'
import { stateReader } from './state-reader.js'
import { connectionLog, failureReason } from './connection-log.js'
import { createConnectionReporter, diagnosticEvents } from './connection-reporter.js'
import { createRelayController } from './relay-control.js'
import { pairedRoutes, preferredPaths } from './peer-paths.js'

import { loadDeviceCertificate } from './device-pair.js'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'

const LOCAL_API = '/api/cross-device/web'
const HUB_API = '/api/v1/web'
const HEARTBEAT_MS = 25_000
const DEVICE_ID = /^[a-zA-Z0-9_-]{1,200}$/
const TOKEN = /^[a-zA-Z0-9_.-]{24,256}$/
const validBytes = n => Number.isSafeInteger(n) && n >= 0
function trafficFields(row) {
  return validBytes(row?.upload_bytes) && validBytes(row?.download_bytes)
    ? { upload_bytes: row.upload_bytes, download_bytes: row.download_bytes } : undefined
}

function failure(code, status = 400) {
  return Object.assign(new Error(code), { status })
}

function errorCode(err) {
  return typeof err?.message === 'string' && /^[a-z0-9_]{1,64}$/.test(err.message)
    ? err.message : 'hub_unavailable'
}

function parseUrl(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw.length > 2048 || !/^https?:\/\/[^/]/i.test(raw) || /[@?#\\\s\u0000-\u001f\u007f]/.test(raw)) return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

function hubRoot(value) {
  const url = parseUrl(value)
  if (!url || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) return null
  return url.origin
}

function identityOf(config) {
  const identity = config.web
  if (!identity || !hubRoot(identity.hub_url) ||
      typeof identity.device_id !== 'string' || !DEVICE_ID.test(identity.device_id) ||
      typeof identity.token !== 'string' || !TOKEN.test(identity.token)) return null
  return identity
}

export function registerWebAccess({ ctx, getConfig, saveIdentity, json, readBody, guard, defaultHub, updater, notifyEnrollment, stateDirectory = join(homedir(), '.dsh', 'cross-device') }) {
  let stopped = false
  let mutable = false
  let heartbeat = Promise.resolve()
  const disposers = []
  let cached
  let reporter
  let missedPresence = 0
  const samples = new Map()
  let eligible = new Map()
  let pingLifetime = new AbortController()
  const log = connectionLog(stateDirectory, undefined, row => reporter?.add(row))
  const readDevices = stateReader(log, 'presence')
  const pairing = {
    log, notifyEnrollment, forgetRevoked,
    async enroll(owner, fingerprint) {
      try { return await request(owner.hub, owner.token, 'POST', '/relay/enroll', { fingerprint }) }
      catch (err) { if (err.status === 404) return null; throw err }
    },
    trust(owner, id, fingerprint) {
      const current = requireGoogleIdentity()
      if (current.device_id !== owner.deviceId || current.token !== owner.token || current.hub_url !== owner.hub ||
          !DEVICE_ID.test(id) || current.blocked_peers?.includes(id)) throw failure('device_not_paired', 403)
      const existing = pairing.peer(id)
      if (!/^[a-f0-9]{64}$/.test(fingerprint) || existing && existing.fingerprint !== fingerprint) throw failure('peer_key_changed', 409)
      if (existing) return existing
      const peers = current.paired_peers || []
      if (peers.length >= 128) throw failure('pair_limit', 409)
      const peer = { device_id: id, fingerprint }
      saveIdentity({ ...current, paired_peers: [...peers, peer] })
      log('pair.enrolled')
      return peer
    },
    peer: id => identityOf(getConfig())?.paired_peers?.find(p => p.device_id === id),
    certificate(identity) {
      const key = JSON.stringify([identity.hub, identity.deviceId])
      if (cached?.key !== key) {
        const promise = loadDeviceCertificate(stateDirectory, identity.hub, identity.deviceId)
        cached = { key, promise }
        promise.catch(() => { if (cached?.promise === promise) cached = null })
      }
      return cached.promise
    },
  }
  const relay = createRelayController(ctx, pairing, updater)

  function endIdentity({ revoked = false } = {}) {
    pingLifetime.abort()
    samples.clear()
    eligible.clear()
    // Closing views synchronously accounts for the last partial minute.
    if (stopped) relay.close()
    else relay.signOut()
    if (!revoked) void reporter?.flush()
    reporter?.close()
    reporter = undefined
  }

  function forgetRevoked(owner) {
    if (stopped || identityOf(getConfig())?.token !== owner.token) return
    endIdentity({ revoked: true })
    saveIdentity(null)
    log('device.signed_out')
  }

  function relayIdentity(identity) {
    return { hub: hubRoot(identity.hub_url), token: identity.token, deviceId: identity.device_id }
  }

  function deviceName() {
    const name = getConfig().device_name
    return (typeof name === 'string' && name.trim() || 'DSH').slice(0, 200)
  }

  function request(hub, token, method, endpoint, body, signal) {
    return createHubClient({ getConfig: () => ({ hub_url: hub, hub_token: token }), redirect: 'error' })
      .request(method, HUB_API + endpoint, body, { authenticated: token !== undefined, signal })
  }

  function forDevice(identity, method, endpoint, body, signal) {
    return request(hubRoot(identity.hub_url), identity.token, method, endpoint, body, signal)
  }

  let pendingRead
  function syncConfiguration(identity) {
    if (pendingRead?.token === identity.token) return pendingRead.promise
    const promise = readDevices(JSON.stringify([identity.hub_url, identity.token]),
      cursor => forDevice(identity, 'GET', '/relay/devices?config=1&since=' + encodeURIComponent(cursor)))
      .then(data => {
        const current = identityOf(getConfig())
        if (stopped || !current || current.token !== identity.token) throw failure('web_identity_changed', 409)
        const settings = data.connection_settings
        if (settings && (!['auto', 'hub'].includes(settings.route) ||
            !Number.isSafeInteger(settings.revision) || settings.revision < 0)) throw failure('invalid_hub_response', 502)
        const previous = current.paired_peers || []
        const peers = new Map(previous.map(peer => [peer.device_id, peer]))
        let changed = false
        for (const device of data.devices) {
          if (!device) continue
          const { device_id, fingerprint, device_name } = device
          if (typeof device_id !== 'string' || !DEVICE_ID.test(device_id) || device_id === current.device_id || !/^[a-f0-9]{64}$/.test(fingerprint) ||
              typeof device_name !== 'string' || current.blocked_peers?.includes(device_id)) continue
          const known = peers.get(device_id)
          // Never replace an existing pin on the strength of a directory response.
          if (known && (known.fingerprint !== fingerprint || known.device_name === device_name)) continue
          if (!known && peers.size >= 128) continue
          peers.set(device_id, { ...known, device_id, fingerprint, device_name })
          changed = true
        }
        const settingsChanged = settings && (settings.revision !== current.connection_settings?.revision ||
          settings.route !== current.connection_settings?.route)
        if (changed || settingsChanged) saveIdentity({ ...current, ...(changed && { paired_peers: [...peers.values()] }),
          ...(settingsChanged && { connection_settings: { route: settings.route, revision: settings.revision } }) })
        return data
      }).finally(() => { if (pendingRead?.promise === promise) pendingRead = null })
    pendingRead = { token: identity.token, promise }
    return promise
  }

  function publishPresence() {
    // Serialize presence updates; the new plugin never publishes a direct URL.
    const pending = heartbeat.then(async () => {
      if (stopped) return
      const config = getConfig()
      const identity = identityOf(config)
      if (identity) {
        const google = identity.login_provider === 'google'
        const active = reporter
        try {
          const ack = await forDevice(identity, 'POST', '/presence', {
            device_name: deviceName(), web_url: null, ...(google && { diagnostics: true }),
          })
          if (stopped || active !== reporter) return
          active?.enable(ack?.diagnostics === true, ack?.traffic === true)
          if (missedPresence) log('presence.recovered', { failures: missedPresence })
          missedPresence = 0
        } catch (error) {
          if (active && active === reporter && !stopped) {
            log('presence.failed', { failures: ++missedPresence, reason: failureReason(error), status: error?.status })
          }
          throw error
        }
        if (google) await syncConfiguration(identity)
      }
    })
    heartbeat = pending.catch(() => {})
    return pending
  }

  function announceIdentity() {
    if (stopped) return
    const identity = identityOf(getConfig())
    if (reporter) endIdentity()
    pingLifetime = new AbortController()
    missedPresence = 0
    if (identity?.login_provider === 'google') {
      reporter = createConnectionReporter(body => forDevice(identity, 'POST', '/diagnostics', body), updater?.snapshot().current)
      relay.enable(relayIdentity(identity))
    }
    void publishPresence().catch(() => {})
  }

  function receiveIdentity(hub, result, provider = null) {
    if (typeof result?.device_id !== 'string' || !DEVICE_ID.test(result.device_id) ||
        typeof result.token !== 'string' || !TOKEN.test(result.token)) {
      throw failure('invalid_hub_response', 502)
    }
    saveIdentity({ hub_url: hub, device_id: result.device_id, token: result.token,
      ...(provider ? { login_provider: provider } : {}) })
    announceIdentity()
  }

  const google = createGoogleWebLogin({
    normalizeHub: hubRoot,
    savedHub: () => getConfig().hub_url || defaultHub,
    currentIdentity: () => identityOf(getConfig()),
    deviceName, request,
    accept(hub, reply, existing) {
      if (!existing) return receiveIdentity(hub, reply, 'google')
      if (reply?.device_id !== existing.device_id || reply.token !== undefined) {
        throw failure('invalid_hub_response', 502)
      }
      const next = { ...existing, login_provider: 'google' }
      saveIdentity(next)
      announceIdentity()
    },
  })

  async function status() {
    const config = getConfig()
    const identity = identityOf(config)
    const syncHub = hubRoot(config.hub_url || defaultHub)
    const result = {
      ...(updater && { plugin_update: updater.snapshot() }),
      joined: Boolean(identity),
      login_provider: identity?.login_provider === 'google' ? 'google' : null,
      hub_url: identity?.hub_url || syncHub || '',
      device_name: deviceName(),
      devices: [],
    }
    const localControl = (hubReady = false) => ({
      remote_control_enabled: relay.enabled(),
      control_ready: hubReady && relay.ready(),
      ...(relay.error() ? { control_error: errorCode({ message: relay.error() }) } : {}),
    })
    if (identity?.login_provider !== 'google') return { ...result, ...localControl() }
    let data
    try {
      data = await syncConfiguration(identity)
      result.connection_settings = data.connection_settings
    } catch (err) {
      if (err.status === 401 && err.message === 'unauthorized' && identityOf(getConfig())?.token === identity.token) {
        forgetRevoked(identity)
        return { ...result, joined: false, login_provider: null, ...localControl() }
      }
      // Do not return stale peers or fall back to the unscoped sync sidebar.
      return { ...result, ...localControl(), web_error: err?.status === 404 ? 'relay_not_ready' : errorCode(err) }
    }
    result.devices = data.devices.filter(d =>
      typeof d?.device_id === 'string' && DEVICE_ID.test(d.device_id) && d.device_id !== identity.device_id &&
      typeof d.device_name === 'string' && (d.status === 'online' || d.status === 'offline'),
    ).map(d => ({
      device_id: d.device_id, device_name: d.device_name, status: d.status,
      web_enabled: d.web_enabled === true,
      account_device: Boolean(d.fingerprint), enrolled_at: d.enrolled_at,
      paired: !identity.blocked_peers?.includes(d.device_id) && Boolean(d.fingerprint) && pairing.peer(d.device_id)?.fingerprint === d.fingerprint,
      route: relay.route(d.device_id), diagnostics: relay.diagnostics(d.device_id),
    }))
    eligible = new Map()
    for (const device of result.devices) {
      if (data.ping && device.paired && device.web_enabled && device.status === 'online' && !device.route) {
        eligible.set(device.device_id, pairing.peer(device.device_id).fingerprint)
        device.can_ping = true
        const sample = samples.get(device.device_id)
        if (sample && performance.now() - sample.start <= 60_000 && sample.done) {
          device.hub_rtt_ms = sample.rtt
        }
      }
    }
    for (const id of samples.keys()) if (!eligible.has(id)) samples.delete(id)
    return { ...result, ...localControl(data.control_ready === true) }
  }

  function requireGoogleIdentity() {
    const identity = identityOf(getConfig())
    if (identity?.login_provider !== 'google') throw failure('google_binding_required', 403)
    return identity
  }

  function requireLocalControl(req) {
    const localHosts = ['127.0.0.1', 'localhost', '[::1]']
    const localAddresses = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
    const origin = parseUrl(req.headers.origin)
    if (!origin || origin.origin !== req.headers.origin || !localHosts.includes(origin.hostname) ||
        origin.protocol !== ctx.webServer.protocol || origin.host !== req.headers.host ||
        Number(origin.port || (origin.protocol === 'https:' ? '443' : '80')) !== ctx.webServer.port ||
        !localAddresses.includes(req.socket.remoteAddress)) {
      throw failure('local_control_only', 403)
    }
  }

  async function open(body) {
    const identity = requireGoogleIdentity()
    if (body.preferred !== undefined && !preferredPaths.includes(body.preferred)) throw failure('invalid_settings')
    if (typeof body.device_id !== 'string' || !DEVICE_ID.test(body.device_id) || body.device_id === identity.device_id) {
      throw failure('invalid_device_id')
    }
    return relay.open(relayIdentity(identity), body.device_id,
      async data => {
        const lease = await forDevice(identity, 'POST', '/relay/open?renew=1', data)
        // Hubs predating the per-lease flag may already sync an account preference.
        return { ...lease, hub_only: lease.hub_only ?? (identityOf(getConfig())?.connection_settings?.route === 'hub') }
      },
      data => forDevice(identity, 'POST', '/relay/close', data),
      data => forDevice(identity, 'POST', '/relay/renew', data), body.preferred)
  }

  function register(path, method, handler, mutation = false) {
    disposers.push(ctx.webServer.register({
      kind: 'exact', path: LOCAL_API + path,
      handler: async (req, res, peer) => {
        if (!guard(req, res, { requireHeader: true, ...(peer && { peer }) })) return
        if (req.method !== method) return json(res, 405, { error: { code: 'method_not_allowed' } })
        if (mutation && mutable) return json(res, 409, { error: { code: 'web_busy' } })
        if (mutation) mutable = true
        try {
          let body
          if (method === 'POST') {
            body = await readBody(req).catch(() => { throw failure('invalid_body') })
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('invalid_body')
          }
          json(res, 200, await handler(body, req, res))
        } catch (err) {
          const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 502
          json(res, status, { error: { code: errorCode(err) } })
        } finally {
          if (mutation) mutable = false
        }
      },
    }))
  }

  // A separate request keeps the list and Open Web usable on a slow host.
  // Share one round trip across panels without requesting any browser lease.
  register('/latency', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    const id = body.device_id
    if (Object.keys(body).length !== 1 || typeof id !== 'string' || !DEVICE_ID.test(id) || id === identity.device_id) {
      throw failure('invalid_device_id')
    }
    const fingerprint = eligible.get(id)
    const valid = () => !stopped && identityOf(getConfig())?.token === identity.token && fingerprint &&
      eligible.get(id) === fingerprint && pairing.peer(id)?.fingerprint === fingerprint && !relay.route(id)
    if (!valid()) throw failure('device_not_paired', 403)
    let sample = samples.get(id)
    if (!sample || performance.now() - sample.start > 60_000) {
      const signal = AbortSignal.any([pingLifetime.signal, AbortSignal.timeout(4500)])
      sample = { start: performance.now(), rtt: null }
      samples.set(id, sample)
      sample.pending = forDevice(identity, 'POST', '/relay/ping', { device_id: id }, signal)
        .then(reply => {
          if (reply?.ok === true && !signal.aborted) sample.rtt = Math.max(1, Math.round(performance.now() - sample.start))
        })
        .catch(() => { /* A failed preview doesn't imply that a direct path is unavailable. */ })
        .finally(() => { sample.done = true })
    }
    await sample.pending
    if (!valid() || samples.get(id) !== sample) throw failure('web_identity_changed', 409)
    return { hub_rtt_ms: sample.rtt }
  })

  register('/diagnostics', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    if (Object.keys(body).length) throw failure('invalid_body')
    let report
    try {
      report = await forDevice(identity, 'GET', '/diagnostics?hours=24')
    } catch (error) {
      if (error.status === 404) throw failure('diagnostics_unsupported', 404)
      throw failure('diagnostics_unavailable', 502)
    }
    if (stopped || identityOf(getConfig())?.token !== identity.token) throw failure('web_identity_changed', 409)
    if (!Array.isArray(report?.summary) || !Array.isArray(report.recent)) throw failure('invalid_hub_response', 502)
    const total = event => report.summary.reduce((sum, row) =>
      row?.event === event && Number.isSafeInteger(row.count) && row.count > 0 ? sum + row.count : sum, 0)
    const deviceRef = id => createHash('sha256').update('bridge-device/1:' + id).digest('hex').slice(0, 16)
    const names = new Map([[deviceRef(identity.device_id), '本机']])
    for (const peer of identity.paired_peers || []) {
      if (typeof peer.device_name === 'string') names.set(deviceRef(peer.device_id), peer.device_name)
    }
    // Project known metadata only, even if a Hub returns extra fields.
    const recent = report.recent.slice(0, 100).filter(row => diagnosticEvents.has(row?.event)).map(row => ({
      event: row.event,
      device: names.get(row.device_ref) || '',
      version: typeof row.version === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(row.version) ? row.version : '',
      time: typeof row.ts === 'string' && Number.isFinite(Date.parse(row.ts)) ? Date.parse(row.ts) : null,
      route: pairedRoutes.includes(row.route) ? row.route : null,
      reason: row.reason ? failureReason({ message: row.reason }) : null,
      connection_id: typeof row.connection_id === 'string' && /^[a-f0-9]{24}$/.test(row.connection_id) ? row.connection_id : null,
      elapsed_ms: Number.isSafeInteger(row.elapsed_ms) && row.elapsed_ms >= 0 ? row.elapsed_ms : null,
      ...(Number.isSafeInteger(row.rtt_ms) && row.rtt_ms >= 0 && row.rtt_ms <= 60000 && { rtt_ms: row.rtt_ms }),
      ...(row.event === 'route.traffic' && trafficFields(row)),
    }))
    const traffic = trafficFields(report.traffic)
    return { opened: total('view.opened'), failed: total('view.failed'), fallback: total('route.fallback'),
      ...(traffic && { traffic }), recent }
  })

  register('/settings', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    const { route, revision } = body
    if (!['auto', 'hub'].includes(route) || !Number.isSafeInteger(revision) || revision < 0) throw failure('invalid_settings')
    await forDevice(identity, 'POST', '/relay/settings', { route, revision })
    return { ok: true }
  }, true)
  register('/revoke', 'POST', async (body, req) => {
    requireLocalControl(req)
    const identity = requireGoogleIdentity()
    if (!DEVICE_ID.test(body.device_id) || body.device_id === identity.device_id) throw failure('invalid_device_id')
    await forDevice(identity, 'POST', '/relay/revoke', { device_id: body.device_id })
    const current = requireGoogleIdentity()
    if (current.token === identity.token) {
      saveIdentity({ ...current, paired_peers: (current.paired_peers || []).filter(p => p.device_id !== body.device_id) })
      relay.closeViews(body.device_id)
      samples.delete(body.device_id)
      eligible.delete(body.device_id)
    }
    log('device.revoked')
    return { ok: true }
  }, true)
  if (updater) {
    register('/update/check', 'POST', async () => {
      await updater.check(true)
      return updater.snapshot()
    })
    register('/update/install', 'POST', (body, req) => {
      requireLocalControl(req)
      return updater.upgrade(body.version)
    })
  }
  register('/status', 'GET', status)
  register('/open', 'POST', open)
  register('/google/start', 'POST', google.start, true)
  register('/google/complete', 'POST', google.complete, true)
  disposers.push(ctx.webServer.register({ kind: 'exact', path: GOOGLE_HANDOFF, handler: serveGoogleHandoff }))

  const timer = setInterval(() => void publishPresence().catch(() => {}), HEARTBEAT_MS)
  timer.unref?.()
  announceIdentity()
  return () => {
    stopped = true
    endIdentity()
    google.dispose()
    clearInterval(timer)
    for (const dispose of disposers) dispose()
  }
}
