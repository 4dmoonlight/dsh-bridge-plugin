import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  let diagnostics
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


test('Google sync persists names, pins and settings and refuses to replace a changed key', async t => {
  const bridge = fixture(t)
  const row = { device_id: 'peer', device_name: 'Mac', status: 'online', web_enabled: true, fingerprint: 'a'.repeat(64) }
  const settings = { route: 'hub', revision: 2 }
  bridge.setDevices(() => ({ devices: [row], connection_settings: settings }))
  const status = await bridge.call('status')
  assert.deepEqual(status.body.connection_settings, settings)
  assert.equal(status.body.devices[0].paired, true)
  assert.deepEqual(bridge.config.web.connection_settings, settings)
  assert.equal(bridge.config.web.paired_peers[0].device_name, 'Mac')
  bridge.restart()
  row.fingerprint = 'b'.repeat(64)
  assert.equal((await bridge.call('status')).body.devices[0].paired, false)
  assert.equal(bridge.config.web.paired_peers[0].fingerprint, 'a'.repeat(64))
  for (const route of ['portal-control', 'pair/card', 'pair/peer', 'pair/frp']) {
    assert.equal(bridge.handlers.has('/api/cross-device/web/' + route), false)
  }
  assert.equal((await bridge.sent('host')).frame.portal_access, undefined)
  assert.equal((await bridge.call('settings', settings, { origin: hub })).status, 403)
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
  const denied = await bridge.call('settings', { route: 'hub', revision: 0 })
  assert.equal(denied.body.error.code, 'google_binding_required')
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

test('VPN preferences stay local, require a current owner origin, and survive restart', async t => {
  const bridge = fixture(t)
  const dir = join(bridge.directory, 'vpn', 'office')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ label: 'Office', private_field: 'never-export' }))
  const device = { device_id: 'peer', device_name: 'Mac', status: 'offline', web_enabled: false }
  bridge.setDevices(() => ({ devices: [device] }))
  const body = { device_id: 'peer', profile: 'office' }
  assert.equal((await bridge.call('vpn', body, { origin: 'https://other.example.test' })).status, 403)
  assert.equal((await bridge.call('vpn', body, { owner: false })).status, 403)
  assert.equal((await bridge.call('vpn', { ...body, profile: '../invalid' })).status, 400)
  assert.equal((await bridge.call('vpn', { ...body, device_id: 'unknown' })).status, 404)
  assert.deepEqual(await bridge.call('vpn', body), { status: 200, body: { ok: true } })
  bridge.restart()
  const { body: status } = await bridge.call('status')
  assert.deepEqual(status.vpn_profiles, [{ id: 'office', label: 'Office', requires_setup: true }])
  assert.equal(status.devices[0].vpn_profile, 'office')
  assert.deepEqual(await bridge.call('vpn', { ...body, profile: '' }), { status: 200, body: { ok: true } })
  assert.equal((await bridge.call('status')).body.devices[0].vpn_profile, '')
})

test('VPN management requires a physical signed-in owner and never sends profile details to the Hub', async t => {
  const bridge = fixture(t)
  for (const path of ['vpn/detail', 'vpn/save']) {
    assert.equal((await bridge.call(path, { id: '' }, { origin: 'https://other.example.test' })).status, 403)
    assert.equal((await bridge.call(path, { id: '' }, { owner: false })).status, 403)
  }
  const fresh = await bridge.call('vpn/detail', { id: '' })
  assert.equal(fresh.status, 200); assert.match(fresh.body.profile.id, /^vpn-[a-f0-9]{10}$/)
  assert.equal('password' in fresh.body.profile || 'psk' in fresh.body.profile, false)
  assert.equal((await bridge.call('vpn/detail', { id: '../x' })).status, 400)
})
