import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectRelayStream } from '../lib/relay-transport.js'
import { registerWebAccess } from '../lib/web-access.js'

const hub = 'https://hub.fixture.test'
const local = 'http://127.0.0.1:3080'
const token = 'web_' + 'x'.repeat(48)
const leaseId = 'L'.repeat(32)

function fixture(t, loginProvider = 'google', updater) {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-test-cert-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const handlers = new Map()
  const wire = []
  const frames = new EventEmitter()
  const config = { web: { hub_url: hub, device_id: 'fixture', token, login_provider: loginProvider } }
  const json = (res, status, body) => Object.assign(res, { status, body })
  const originalFetch = globalThis.fetch
  const originalWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  let devices = () => ({ control_ready: true, devices: [] })
  let diagnostics, ping, preview
  let disposer

  class FixtureWebSocket extends EventTarget {
    constructor(url) {
      super()
      assert.equal(url.href, 'wss://hub.fixture.test/api/v1/web/relay')
      this.readyState = 0
      queueMicrotask(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
      })
    }

    receive(frame) {
      this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) }))
    }

    send(text) {
      assert.equal(this.readyState, 1)
      const frame = JSON.parse(text)
      if (!this.first) {
        this.first = frame
        wire.push({ socket: this, frame })
        frames.emit('sent')
        if (frame.type === 'host') queueMicrotask(() => this.receive({ type: 'ready' }))
      } else queueMicrotask(() => this.peer?.receive(frame))
    }

    close() {
      // No close notification to the remote peer: revocation must not need
      // an acknowledgement, even when the network has stopped responding.
      this.readyState = 3
    }
  }

  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: FixtureWebSocket })
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer ' + token)
    if (url === hub + '/api/v1/web/relay/enroll') return { ok: true, text: async () => '{"enrolled":true}' }
    if (url === hub + '/api/v1/web/presence') return { ok: true, text: async () => '{}' }
    if (url === hub + '/api/v1/web/relay/preview?samples=3') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { device_id: 'peer' })
      return preview(init.signal)
    }
    if (url === hub + '/api/v1/web/relay/ping') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { device_id: 'peer' })
      return ping()
    }
    if (url === hub + '/api/v1/web/diagnostics?hours=24') {
      assert.equal(init.method, 'GET')
      return diagnostics()
    }
    assert.equal(new URL(url).pathname, '/api/v1/web/relay/devices')
    const data = await devices()
    return { ok: true, text: async () => JSON.stringify(data) }
  }
  function restart() {
    disposer?.()
    disposer = registerWebAccess({
      ctx: { webServer: {
        protocol: 'http:', port: 3080, getOrigin: () => local,
        register({ path, handler }) { handlers.set(path, handler); return () => handlers.delete(path) },
      } },
      getConfig: () => config, stateDirectory: directory, updater,
      saveIdentity(identity) { config.web = identity },
      json,
      readBody: async req => req.body,
      guard(req, res, opts) {
        assert.deepEqual(opts, { requireHeader: true })
        if (req.owner && req.headers['x-cross-device'] === '1') return true
        json(res, 403, { error: { code: 'forbidden' } })
        return false
      },
    })
  }
  restart()
  t.after(() => {
    disposer()
    globalThis.fetch = originalFetch
    if (originalWebSocket) Object.defineProperty(globalThis, 'WebSocket', originalWebSocket)
    else delete globalThis.WebSocket
  })

  return {
    restart, wire, config, handlers, directory,
    setDevices: create => { devices = create },
    setDiagnostics: create => { diagnostics = create },
    setPreview: create => { preview = create },
    setPing: create => { ping = create },
    async call(path, body, options = {}) {
      const res = {}
      const { owner = true, origin = local, header = '1', address = '127.0.0.1' } = options
      await handlers.get('/api/cross-device/web/' + path)({
        method: body === undefined ? 'GET' : 'POST', body, owner,
        headers: { origin, host: '127.0.0.1:3080', 'x-cross-device': header },
        socket: { remoteAddress: address },
      }, res)
      return res
    },
    async sent(type, ordinal = 0) {
      const signal = AbortSignal.timeout(5000)
      for (;;) {
        const item = wire.filter(({ frame }) => frame.type === type)[ordinal]
        if (item) return item
        await once(frames, 'sent', { signal })
      }
    },
  }
}

test('abort immediately after the relay handshake rejects before returning a stream', async (t) => {
  const bridge = fixture(t)
  const abort = new AbortController()
  const pending = connectRelayStream(hub, { type: 'viewer', token, lease_id: leaseId }, abort.signal)
  const viewer = await bridge.sent('viewer')
  viewer.socket.receive({ type: 'connected' })
  abort.abort()
  await assert.rejects(pending, { message: 'relay_closed' })
  assert.equal(viewer.socket.readyState, 3)
})

test('first ciphertext arriving with the connected notification survives rendezvous', async t => {
  const bridge = fixture(t)
  const bytes = Buffer.from([0x16, 3, 1, 0xff])
  for (const [ordinal, mux] of [false, true].entries()) {
    const abort = new AbortController()
    const pending = connectRelayStream(hub, { type: 'viewer', token, lease_id: leaseId, ...(mux && { mux }) }, abort.signal)
    const { socket } = await bridge.sent('viewer', ordinal)
    socket.receive({ type: 'connected' })
    if (mux) socket.dispatchEvent(Object.assign(new Event('message'), { data: Uint8Array.from(bytes).buffer }))
    else socket.receive({ type: 'data', data: bytes.toString('base64') })
    const stream = await pending
    assert.deepEqual(stream.read(), bytes)
    abort.abort()
  }
})


test('Google sync persists names and pins, ignores legacy settings and refuses to replace a changed key', async t => {
  const bridge = fixture(t)
  const row = { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'a'.repeat(64) }
  const settings = { route: 'hub', revision: 2 }
  bridge.setDevices(() => ({ devices: [row], connection_settings: settings }))
  const status = await bridge.call('status')
  assert.equal(status.body.connection_settings, undefined)
  assert.equal(status.body.devices[0].paired, true)
  assert.equal(bridge.config.web.connection_settings, undefined)
  assert.equal(bridge.config.web.paired_peers[0].device_name, 'Mac')
  bridge.restart()
  row.fingerprint = 'b'.repeat(64)
  assert.equal((await bridge.call('status')).body.devices[0].paired, false)
  assert.equal(bridge.config.web.paired_peers[0].fingerprint, 'a'.repeat(64))
  for (const route of ['portal-control', 'pair/card', 'pair/peer', 'pair/frp']) {
    assert.equal(bridge.handlers.has('/api/cross-device/web/' + route), false)
  }
  assert.equal((await bridge.sent('host')).frame.portal_access, undefined)
  assert.equal(bridge.handlers.has('/api/cross-device/web/settings'), false)
})

test('the local owner can preview a ready peer once without creating a browser lease', async t => {
  const bridge = fixture(t)
  const row = { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'a'.repeat(64) }
  const body = { device_id: 'peer' }
  let supported = false, calls = 0
  bridge.setDevices(() => ({ devices: [row], ping: supported }))
  bridge.setPing(() => { calls++; return { ok: true, text: async () => '{"ok":true}' } })
  assert.equal((await bridge.call('status')).body.devices[0].can_ping, undefined)
  assert.equal((await bridge.call('latency', body)).status, 403)
  supported = true
  assert.equal((await bridge.call('status')).body.devices[0].can_ping, true)
  for (const options of [{ owner: false }, { header: '' }, { origin: hub }, { address: '192.0.2.1' }]) {
    assert.equal((await bridge.call('latency', body, options)).status, 403)
  }
  assert.equal((await bridge.call('latency', { ...body, address: '127.0.0.1' })).status, 400)
  assert.equal((await bridge.call('latency', { device_id: 'other' })).status, 403)
  assert.equal(calls, 0)
  const [a, b] = await Promise.all([bridge.call('latency', body), bridge.call('latency', body)])
  assert.equal(a.status, 200)
  assert.deepEqual(a.body.routes, b.body.routes)
  assert.equal(a.body.route_preview, false)
  assert.ok(a.body.retry_ms > 0)
  assert.ok(a.body.hub_rtt_ms > 0)
  assert.equal((await bridge.call('status')).body.devices[0].hub_rtt_ms, a.body.hub_rtt_ms)
  assert.equal(calls, 1)
  row.status = 'offline'
  assert.equal((await bridge.call('status')).body.devices[0].hub_rtt_ms, undefined)
  assert.equal((await bridge.call('latency', body)).status, 403)
})

test('preview failures leave the paired device ready and do not expose Hub error details', async t => {
  const bridge = fixture(t)
  bridge.setDevices(() => ({ ping: true, devices: [
    { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'b'.repeat(64) },
  ] }))
  bridge.setPing(() => { throw Error('private-fixture-error') })
  await bridge.call('status')
  const res = await bridge.call('latency', { device_id: 'peer' })
  assert.equal(res.status, 200)
  assert.equal(res.body.hub_rtt_ms, null)
  assert.deepEqual(res.body.routes, [])
  assert.deepEqual(res.body.route_failures, [{ route: 'hub', reason: 'unavailable' }])
  const { devices } = (await bridge.call('status')).body
  assert.equal(devices[0].web_enabled, true)
  assert.equal(devices[0].hub_rtt_ms, null)
  assert.deepEqual(devices[0].route_failures, res.body.route_failures)
})

test('retired configuration and connection routes are unavailable even with an old profile', async t => {
  const bridge = fixture(t)
  bridge.config.web.vpn_routes = [{ profile: 'old', device_id: 'peer' }]
  for (const endpoint of ['vpn', 'vpn/save', 'vpn/detail']) {
    assert.equal(bridge.handlers.has('/api/cross-device/web/' + endpoint), false)
  }
  assert.doesNotMatch(JSON.stringify((await bridge.call('status')).body), /vpn/i)
})

test('the local report projects only validated byte counts from the same-account totals', async t => {
  const bridge = fixture(t)
  const traffic = { upload_bytes: 0, download_bytes: 5234 }
  bridge.setDiagnostics(() => ({ ok: true, text: async () => JSON.stringify({
    summary: [], traffic: { ...traffic, extra: 'hidden' }, recent: [
      { event: 'route.traffic', upload_bytes: 10, download_bytes: 20, extra: 'hidden' },
      { event: 'route.traffic', upload_bytes: -7, download_bytes: 20 },
    ],
  }) }))
  const { body } = await bridge.call('diagnostics', {})
  assert.deepEqual(body.traffic, traffic)
  assert.equal(body.recent[0].upload_bytes, 10)
  assert.equal(body.recent[1].download_bytes, undefined)
  assert.doesNotMatch(JSON.stringify(body), /hidden/)
})

test('daily diagnostics require the local owner and project only known Hub metadata', async t => {
  const bridge = fixture(t)
  let reads = 0
  const secret = 'private-fixture-value'
  bridge.setDiagnostics(() => {
    reads++
    return { ok: true, text: async () => JSON.stringify({
      summary: [{ event: 'view.opened', count: 4 }, { event: 'route.failed', count: 2 }, { event: 'view.failed', count: 1 }],
      recent: [{ event: 'route.selected', route: 'iroh', connection_id: 'a'.repeat(24), token: secret, device: secret },
        { event: secret, route: 'frp' }, { event: 'host.retry', version: secret, connection_id: secret, reason: secret }],
      secret,
    }) }
  })
  for (const options of [{ owner: false }, { header: '' }, { origin: hub }, { address: '192.0.2.1' }]) {
    assert.equal((await bridge.call('diagnostics', {}, options)).status, 403)
  }
  assert.equal((await bridge.call('diagnostics', { hours: 100 })).status, 400)
  assert.equal(reads, 0)
  const { status, body } = await bridge.call('diagnostics', {})
  assert.equal(status, 200)
  assert.equal(body.opened, 4)
  assert.equal(body.failed, 1)
  assert.equal(body.recent.length, 2)
  assert.equal(body.recent[0].connection_id, 'a'.repeat(24))
  assert.equal(body.recent[0].route, 'iroh')
  assert.ok(!JSON.stringify(body).includes(secret))
  bridge.setDiagnostics(() => ({ ok: false, status: 404, text: async () => '' }))
  assert.equal((await bridge.call('diagnostics', {})).body.error.code, 'diagnostics_unsupported')
  bridge.setDiagnostics(() => { throw Error(secret) })
  assert.equal((await bridge.call('diagnostics', {})).body.error.code, 'diagnostics_unavailable')
  bridge.config.web.login_provider = 'legacy'
  assert.equal((await bridge.call('diagnostics', {})).status, 403)
})

test('a legacy identity cannot write account connection settings', async t => {
  const bridge = fixture(t, 'legacy')
  assert.equal(bridge.handlers.has('/api/cross-device/web/settings'), false)
  assert.equal(bridge.config.web.connection_settings, undefined)
})

test('only the owner on the same loopback origin can install a plugin update', async t => {
  const installs = []
  const bridge = fixture(t, null, { check() {}, snapshot: () => ({ available: '0.5.0' }),
    upgrade(version) { installs.push(version); return { ok: true } } })
  assert.equal((await bridge.call('update/check', {})).body.available, '0.5.0')
  for (const options of [{ owner: false }, { header: '' }, { origin: 'https://other.example' }, { address: '192.0.2.1' }]) {
    assert.equal((await bridge.call('update/install', { version: '0.5.0' }, options)).status, 403)
  }
  assert.deepEqual(installs, [])
  assert.equal((await bridge.call('update/install', { version: '0.5.0' })).status, 200)
  assert.deepEqual(installs, ['0.5.0'])
})

test('a latency-incapable peer falls back to one Hub ping, not an unverified direct connection', async t => {
  const bridge = fixture(t)
  const row = { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'a'.repeat(64) }
  bridge.setDevices(() => ({ devices: [row], route_preview: true, ping: true }))
  let previews = 0, pings = 0
  bridge.setPreview(() => {
    previews++
    return { ok: false, status: 409, text: async () => '{"error":{"code":"preview_unsupported"}}' }
  })
  bridge.setPing(() => { pings++; return { ok: true, text: async () => '{"ok":true}' } })
  assert.equal((await bridge.call('status')).body.devices[0].route_preview, true)
  const { body } = await bridge.call('latency', { device_id: 'peer' })
  assert.equal(body.route_preview, false)
  assert.deepEqual(body.routes, [{ route: 'hub', path_kind: 'relay', rtt_ms: body.hub_rtt_ms }])
  assert.equal((await bridge.call('status')).body.devices[0].route_preview, false)
  assert.deepEqual([previews, pings], [1, 1])
})

test('a preview is local only, deduplicated, and aborted when a target leaves the directory', async t => {
  const bridge = fixture(t)
  const row = { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'a'.repeat(64) }
  bridge.setDevices(() => ({ devices: [row], route_preview: true, ping: true }))
  let count = 0, cancelled = false
  bridge.setPreview(signal => new Promise((resolve, reject) => {
    count++
    signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason) }, { once: true })
  }))
  const request = { device_id: 'peer' }
  await bridge.call('status')
  assert.equal((await bridge.call('latency', request, { origin: hub })).status, 403)
  assert.equal(count, 0)
  const pending = Promise.all([bridge.call('latency', request), bridge.call('latency', request)])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(count, 1)
  row.status = 'offline'
  await bridge.call('status')
  assert.equal(cancelled, true)
  for (const res of await pending) assert.equal(res.status, 409)
  assert.ok(!bridge.wire.some(item => item.frame.type === 'viewer'))
})
