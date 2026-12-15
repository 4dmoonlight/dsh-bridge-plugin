import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { test } from 'node:test'
import { setImmediate as settle, setTimeout as wait } from 'node:timers/promises'
import { fastestCarrier, latencyBinding } from '../lib/route-latency.js'
import { createRelayCertificate, relayClientTls } from '../lib/relay-transport.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { pairedRoutes } from '../lib/peer-paths.js'
import { createMuxClient } from '../lib/relay-mux.js'
import { readBytes } from '../lib/lan-offer.js'

test('rank by RTT, ignoring startup cost and cancelling hung or slower candidates', async () => {
  const failures = [], signals = new Map()
  const winner = await fastestCarrier({
    signal: new AbortController().signal, routes: ['hub', 'lan', 'frp', 'xtcp'], timeout: 80,
    current: { route: 'hub', measure: async () => 55 },
    async prepare(route, signal) {
      signals.set(route, signal)
      if (route === 'xtcp') return new Promise(() => {})
      if (route === 'lan') await wait(10)
      return { route }
    },
    measure: async socket => socket.route === 'lan' ? 4 : 41,
    onFailure: route => failures.push(route), onMeasure() {},
  })
  assert.equal(winner.route, 'lan')
  assert.equal(winner.rtt, 4)
  assert.deepEqual(failures, ['xtcp'])
  assert.equal(signals.get('xtcp').aborted, true)
  assert.equal(signals.get('frp').aborted, true)
  assert.equal(signals.get('lan').aborted, false)
})

test('a failed or tied challenger leaves the current carrier in place', async () => {
  const winner = await fastestCarrier({
    signal: new AbortController().signal, routes: ['frp', 'xtcp', 'hub'],
    current: { route: 'hub', measure: async () => 10 },
    async prepare(route) {
      if (route === 'xtcp') throw Error('timeout')
      return {}
    },
    measure: async () => 10, onFailure() {}, onMeasure() {},
  })
  assert.equal(winner.route, 'hub')
  assert.equal(winner.socket, undefined)
})

const nativeRoutes = (process.env.DSH_BRIDGE_TEST_PATHS || '').split(',').filter(Boolean)

async function pairedFixture(t, { preview = false, legacy = false } = {}) {
  function override(name, value) {
    const old = process.env[name]
    process.env[name] = value
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
  }
  if (!preview || !nativeRoutes.includes('iroh')) override('DSH_BRIDGE_IROH_BIN', '/nonexistent/test-helper')
  if (!preview || !nativeRoutes.some(r => ['webrtc', 'tailcat'].includes(r))) override('DSH_BRIDGE_GO_BIN', '/nonexistent/test-helper')
  else if (!nativeRoutes.includes('tailcat')) override('DSH_BRIDGE_DERP_MAP_URL', 'http://127.0.0.1:1/unavailable')
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const stop = new AbortController()
  const lease = { lease_id: 'D'.repeat(32), viewer_id: 'v', authority: 'example.localhost:4400',
    expires_at: Date.now() + 60000, grant_hash: 'a'.repeat(43), paths: true, latency: true, preview }
  const events = [], received = [], transports = [], measured = []
  const log = (event, fields) => events.push({ event, ...fields })
  const target = createPairedHost({ certificate: host, signal: stop.signal, peer: () => viewer, log,
    target: { accept(_info, stream, route) { received.push(route); stream.pipe(stream) },
      renew() { received.push('renew'); return true }, closeLease() { received.push('close') } } })
  t.after(() => stop.abort())
  assert.ok(target.add({ ...lease, renewable: true, viewer_fingerprint: viewer.fingerprint,
    preview: legacy ? undefined : lease.preview }))
  const listener = async route => {
    const server = createServer(raw => void target.accept(raw, lease.lease_id, route))
    server.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    return server.address().port
  }
  const hub = await listener('hub'), probe = await listener('probe')
  const frp = await target.listen(0), xtcp = await target.listen(0, 'xtcp')
  const tcp = (port, signal) => {
    const socket = connect({ host: '127.0.0.1', port, signal })
    transports.push(socket)
    return socket
  }
  const history = {}
  const options = {
    peer: host, certificate: viewer, lease, signal: stop.signal, history, log, preview,
    onMeasure: (route, rtt) => measured.push([route, rtt]),
    relay: (s, negotiate) => tcp(negotiate ? probe : hub, s),
    xtcp: s => tcp(xtcp, s), stcp: s => tcp(frp, s),
  }
  return { options, events, received, transports, measured, target, stop, history, lease }
}

test('pinned paths including XTCP and Hub are measured separately, switching drains old streams', { timeout: 18000 }, async t => {
  const { options, events, received, measured: samples, target, stop, history, lease } = await pairedFixture(t)
  const dial = (signal, current) => dialPaired({ ...options, signal, current })
  const mux = createMuxClient(dial)
  t.after(() => mux.close())
  await mux.ready()
  const measured = events.filter(e => e.event === 'route.measured')
  for (const route of ['hub', 'frp', 'xtcp']) {
    assert.ok(measured.some(e => e.route === route), JSON.stringify(events))
  }
  assert.equal(history.rtt, Math.min(...measured.map(e => e.rtt)))
  assert.equal(events.filter(e => e.event === 'carrier.accept').length, 1)
  const old = history.lastRoute
  const first = await mux.open(stop.signal)
  const echo = async stream => {
    stream.write('alive')
    assert.equal(String(await readBytes(stream, 5)), 'alive')
  }
  await echo(first)
  assert.ok(Number.isFinite(await mux.measure({ fresh: true })))
  await dial(stop.signal, { route: old, measure: async () => 9999, replace: mux.replace })
  assert.deepEqual(samples, events.filter(e => e.event === 'route.measured').map(e => [e.route, e.rtt]))
  assert.ok(samples.some(([route, rtt]) => route === old && rtt === 9999))
  assert.notEqual(history.lastRoute, old)
  await echo(first)
  const second = await mux.open(stop.signal)
  await echo(second)
  assert.deepEqual(received, [old, history.lastRoute])
  assert.equal(events.filter(e => e.event === 'carrier.accept').length, 2)
  const closed = [first, second].map(stream => once(stream, 'close').catch(() => {}))
  target.closeLease(lease.lease_id)
  await Promise.all(closed)
})

for (const legacy of [false, true]) {
  test(`preview measures all available routes without admission on a ${legacy ? '0.5.4' : 'preview-aware'} host`, { timeout: 15000 }, async t => {
    const { options, events, received, transports, measured, history, target, lease } = await pairedFixture(t, { preview: true, legacy })
    assert.equal(await dialPaired(options), undefined)
    assert.deepEqual(new Set(events.filter(e => e.event === 'route.start').map(e => e.route)), new Set(pairedRoutes))
    for (const name of ['xtcp', 'frp', 'hub', ...nativeRoutes]) {
      assert.ok(measured.some(([route, rtt]) => route === name && Number.isFinite(rtt) && rtt >= 0), JSON.stringify(events))
    }
    assert.equal(measured.length, new Set(measured.map(([route]) => route)).size)
    assert.ok(transports.every(socket => socket.destroyed))
    assert.deepEqual(history, {})
    assert.deepEqual(received, [])
    assert.ok(!events.some(e => ['route.selected', 'carrier.accept', 'route.fallback'].includes(e.event)))
    if (!legacy) {
      assert.equal(target.renew(lease.lease_id, Date.now() + 120000), false)
      target.closeLease(lease.lease_id)
      assert.deepEqual(received, [])
    }
  })
}

test('preview rejects mismatched lease flags and cannot admit a bare or pipelined browser proof', async t => {
  const { options, lease, events, received, transports } = await pairedFixture(t, { preview: true })
  await assert.rejects(dialPaired({ ...options, preview: false }), /invalid_preview/)
  for (const fields of [{ preview: false }, { hub_only: true }, { latency: false }, { paths: false }]) {
    await assert.rejects(dialPaired({ ...options, lease: { ...lease, ...fields } }), /invalid_preview/)
  }
  assert.equal(transports.length, 0)
  // The host must enforce its own lease even when the viewer omits preview.
  await assert.rejects(dialPaired({ ...options, preview: false, preferred: 'hub',
    lease: { ...lease, preview: false } }), /pair_handshake_failed/)
  const proof = createHash('sha256').update(JSON.stringify([lease.lease_id, lease.authority, lease.grant_hash, lease.expires_at])).digest()
  const tls = await relayClientTls(options.relay(options.signal), options.peer.fingerprint, options.certificate)
  t.after(() => tls.destroy())
  tls.write(Buffer.concat([Buffer.from(lease.lease_id), latencyBinding(proof), Buffer.from([0, 1]), proof]))
  assert.deepEqual(await readBytes(tls, 3), Buffer.from([1, 0, 1]))
  await assert.rejects(readBytes(tls, 1), /pair_handshake_failed/)
  assert.ok(!events.some(e => e.event === 'carrier.accept'))
  assert.deepEqual(received, [])
})

test('a failed preview never falls back to a real connection or changes route history', async () => {
  const events = [], history = {}
  const unavailable = async () => { throw Error('relay_unavailable') }
  await dialPaired({ preview: true, peer: {}, lease: { preview: true, paths: true, latency: true },
    signal: new AbortController().signal, history, log: (event, fields) => events.push({ event, ...fields }),
    relay: unavailable, stcp: unavailable, xtcp: unavailable, onRoute: assert.fail, onMeasure: assert.fail })
  assert.equal(events.filter(e => e.event === 'route.start' && e.route === 'hub').length, 1)
  assert.ok(!events.some(e => e.event === 'route.fallback'))
  assert.deepEqual(history, {})
})

test('preview publishes and tears down fast paths immediately while other candidates have eight seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals = new Map(), closed = [], failed = [], samples = []
  const scan = fastestCarrier({
    preview: true, signal: new AbortController().signal, routes: ['lan', 'xtcp', 'hub'],
    async prepare(route, signal) {
      signals.set(route, signal)
      if (route === 'hub') return new Promise(() => {})
      if (route === 'xtcp') await new Promise(resolve => setTimeout(resolve, 7900))
      return { route, destroy() { closed.push(route) } }
    },
    measure: async socket => socket.route === 'lan' ? 2 : 1,
    onFailure: route => failed.push(route), onMeasure: (route, rtt) => samples.push([route, rtt]),
  })
  await settle()
  assert.equal(signals.size, 3)
  assert.deepEqual(samples, [['lan', 2]])
  assert.deepEqual(closed, ['lan'])
  assert.equal(signals.get('lan').aborted, true)
  t.mock.timers.tick(7999)
  await settle()
  assert.deepEqual(samples, [['lan', 2], ['xtcp', 1]])
  assert.deepEqual(closed, ['lan', 'xtcp'])
  assert.equal(signals.get('hub').aborted, false)
  t.mock.timers.tick(1)
  assert.equal(await scan, undefined)
  assert.deepEqual(failed, ['hub'])
  assert.equal(signals.get('hub').aborted, true)
})

test('manual Hub skips probes and FRP even when all helpers are available', async t => {
  const { options, events, transports, history } = await pairedFixture(t)
  const socket = await dialPaired({ ...options, preferred: 'hub' })
  t.after(() => socket.destroy())
  assert.equal(history.lastRoute, 'hub')
  assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['hub'])
  assert.equal(transports.length, 1)
})

test('a cached XTCP winner keeps priority through slow startup without another comparison', async t => {
  const { options, events, history, measured } = await pairedFixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = dialPaired({ ...options, reuse: 'xtcp', async xtcp(signal) {
    await new Promise(resolve => setTimeout(resolve, 5500))
    return options.xtcp(signal)
  } })
  t.mock.timers.tick(5400)
  await settle()
  assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['xtcp'])
  t.mock.timers.tick(100)
  const socket = await pending
  t.after(() => socket.destroy())
  assert.equal(history.lastRoute, 'xtcp')
  assert.deepEqual(measured, [])
  assert.deepEqual(events.filter(e => e.event === 'carrier.accept').map(e => e.route), ['xtcp'])
})

for (const hang of [false, true]) {
  test(`a cached route falls back to Hub on ${hang ? 'timeout' : 'immediate failure'} without a second scan`, async t => {
    const { options, events, history, measured } = await pairedFixture(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let attempt
    const pending = dialPaired({ ...options, reuse: 'xtcp', async xtcp(signal) {
      attempt = signal
      if (hang) return new Promise(() => {})
      throw Error('unavailable')
    } })
    if (hang) t.mock.timers.tick(8000)
    const socket = await pending
    t.after(() => socket.destroy())
    assert.equal(attempt.aborted, true)
    assert.equal(history.lastRoute, 'hub')
    assert.deepEqual(measured, [])
    assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['xtcp', 'hub'])
    assert.deepEqual(events.filter(e => e.event === 'carrier.accept').map(e => e.route), ['hub'])
  })
}
