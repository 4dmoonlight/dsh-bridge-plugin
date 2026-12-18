import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { test } from 'node:test'
import { setImmediate as settle, setTimeout as wait } from 'node:timers/promises'
import { sampleLatency } from '../lib/route-policy.js'
import { fastestCarrier, latencyBinding } from '../lib/route-latency.js'
import { createRelayCertificate, relayClientTls } from '../lib/relay-transport.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { pairedRoutes } from '../lib/peer-paths.js'
import { createMuxClient } from '../lib/relay-mux.js'
import { readBytes } from '../lib/lan-offer.js'

test('initial ranking ignores startup cost and cancels hung or slower candidates', async () => {
  const failures = [], signals = new Map()
  const winner = await fastestCarrier({
    signal: new AbortController().signal, routes: ['hub', 'lan', 'frp', 'xtcp'], timeout: 80,
    async prepare(route, signal) {
      signals.set(route, signal)
      if (route === 'xtcp') return new Promise(() => {})
      if (route === 'lan') await wait(10)
      return { route }
    },
    measure: async socket => ({ lan: 4, hub: 55, frp: 41 })[socket.route],
    onFailure: route => failures.push(route), onMeasure() {},
  })
  assert.equal(winner.route, 'lan')
  assert.equal(winner.rtt, 4)
  assert.deepEqual(failures, ['xtcp'])
  assert.equal(signals.get('xtcp').aborted, true)
  assert.equal(signals.get('frp').aborted, true)
  assert.equal(signals.get('hub').aborted, true)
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

const directIce = { path_kind: 'direct', local_type: 'host', remote_type: 'host' }

test('live comparisons require the same winner twice, using the raw 100 ms boundary', async () => {
  let rechecks = 0, delay = 104.99
  const current = { route: 'webrtc', pathInfo: directIce, recheck() { rechecks++ },
    measure: async () => ({ rtt: delay, rtt_samples: 3, rtt_spread_ms: 400 }) }
  const trial = async (route = 'lan') => {
    let pending
    const result = await fastestCarrier({
      routes: ['webrtc', route], signal: new AbortController().signal, current,
      async prepare(name, signal) { pending = signal; return { route: name } },
      measure: async () => ({ rtt: 5, rtt_samples: 3, rtt_spread_ms: 1 }),
      onFailure: assert.fail,
    })
    assert.equal(pending.aborted, result.socket === undefined)
    return result.route
  }
  assert.equal(await trial(), 'webrtc')
  assert.equal(rechecks, 0)
  delay = 105
  assert.equal(await trial(), 'webrtc')
  assert.equal(rechecks, 1)
  delay = 104.99
  assert.equal(await trial(), 'webrtc')
  delay = 105
  assert.equal(await trial(), 'webrtc')
  assert.equal(await trial('ipv6'), 'webrtc')
  assert.equal(await trial(), 'webrtc')
  assert.equal(await trial(), 'lan')
  assert.equal(rechecks, 4)
  assert.equal(current.pendingSwitch, undefined)
})

test('a missing active reading resets confirmation without admitting a challenger', async () => {
  let delay = 175
  const current = { route: 'lan', measure: async () => delay }
  const check = () => fastestCarrier({
    routes: ['webrtc', 'lan'], signal: new AbortController().signal, current,
    prepare: async () => ({ pathInfo: directIce }), measure: async () => 7, onFailure() {},
  })
  assert.equal((await check()).route, 'lan')
  delay = undefined
  assert.equal(await check(), undefined)
  delay = 175
  assert.equal((await check()).route, 'lan')
  assert.equal((await check()).route, 'webrtc')
})

test('live ranking includes spread, prefers nearby LAN and retains raw RTTs', async () => {
  const select = spread => fastestCarrier({
    signal: new AbortController().signal, routes: ['webrtc', 'lan'],
    prepare: async route => ({ route, pathInfo: directIce }),
    measure: async ({ route }) => route === 'lan'
      ? { rtt: 12, rtt_samples: 3, rtt_spread_ms: spread }
      : { rtt: 5, rtt_samples: 3, rtt_spread_ms: 0 },
    onFailure: assert.fail,
  })
  assert.equal((await select(12)).rtt, 12)
  assert.equal((await select(13)).route, 'webrtc')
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

test('a missed heartbeat keeps live streams and a confirmed switch drains them', { timeout: 18000 }, async t => {
  const { options, events, received, measured: samples, target, stop, history, lease } = await pairedFixture(t)
  const dial = (signal, current) => dialPaired({ ...options, signal, current,
    preferred: current ? undefined : 'hub',
    relay: (s, probe) => { if (probe) throw Error('no_address'); return options.relay(s) },
    xtcp: s => Object.assign(options.xtcp(s), { pathInfo: { path_kind: 'direct' } }),
  })
  const mux = createMuxClient(dial)
  t.after(() => mux.close())
  await mux.ready()
  assert.equal(events.filter(e => e.event === 'carrier.accept').length, 1)
  const old = history.lastRoute
  assert.equal(old, 'hub')
  const first = await mux.open(stop.signal)
  const echo = async stream => {
    stream.write('alive')
    assert.equal(String(await readBytes(stream, 5)), 'alive')
  }
  await echo(first)
  assert.ok(Number.isFinite(await mux.measure({ fresh: true })))
  const current = { route: old, measure: async () => { throw Error('timeout') }, replace: mux.replace }
  await dial(stop.signal, current)
  assert.equal(history.lastRoute, old)
  await echo(first)
  current.measure = async () => 400
  await dial(stop.signal, current)
  assert.equal(events.filter(e => e.event === 'carrier.accept').length, 1)
  assert.equal(history.lastRoute, old)
  await echo(first)
  await dial(stop.signal, current)
  for (const route of ['hub', 'frp', 'xtcp']) {
    assert.ok(samples.some(([name]) => name === route))
  }
  assert.deepEqual(samples, events.filter(e => e.event === 'route.measured').map(e => [e.route, e.rtt]))
  assert.ok(events.some(e => e.event === 'route.failed' && e.route === old))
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

test('a lost LAN connection can retry WebRTC before Hub even without a cached survey', async t => {
  const { options, events, history } = await pairedFixture(t)
  const socket = await dialPaired({ ...options, reuse: 'lan',
    relay: (s, probe) => { if (probe) throw Error('no_address'); return options.relay(s) },
  })
  t.after(() => socket.destroy())
  assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['lan', 'webrtc', 'hub'])
  assert.equal(history.lastRoute, 'hub')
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

test('a verified direct path cannot displace a faster live Hub connection', async () => {
  const kinds = new Map()
  const choice = await fastestCarrier({
    signal: new AbortController().signal, routes: ['webrtc', 'hub', 'xtcp', 'frp', 'tailcat'],
    current: { route: 'hub', measure: async () => 236 },
    async prepare(route) {
      return { route, pathInfo: route === 'webrtc'
        ? { path_kind: 'relay', local_type: 'host', remote_type: 'relay' }
        : route === 'xtcp' ? { path_kind: 'direct' } : undefined }
    },
    measure: async socket => ({ webrtc: 224, frp: 233, xtcp: 245, tailcat: 225 })[socket.route],
    onFailure() { assert.fail('unexpected failure') },
    onMeasure(route, ms, info) { kinds.set(route, info.path_kind) },
  })
  assert.equal(choice.route, 'hub')
  assert.equal(choice.socket, undefined)
  assert.equal(kinds.get('webrtc'), 'relay')
  assert.equal(kinds.get('xtcp'), 'direct')
  assert.equal(kinds.get('tailcat'), 'unknown')
})

test('a supported peer echoes three times and the actual connection reports its authenticated path', async t => {
  const { options, history, events, target, lease } = await pairedFixture(t)
  target.closeLease(lease.lease_id)
  lease.rtt_samples = 3
  assert.ok(target.add(lease))
  const xtcp = signal => Object.assign(options.xtcp(signal), { pathInfo: { path_kind: 'direct' } })
  const socket = await dialPaired({ ...options, xtcp,
    relay: (signal, probe) => { if (probe) throw Error('no_address'); return options.relay(signal) },
  })
  t.after(() => socket.destroy())
  assert.equal(history.lastRoute, 'xtcp')
  const row = events.find(e => e.event === 'route.measured' && e.route === 'xtcp')
  assert.equal(row.rtt_samples, 3)
  assert.ok(row.rtt_spread_ms >= 0)
  assert.equal(row.path_kind, 'direct')
  assert.equal(events.find(e => e.event === 'route.selected').path_kind, 'direct')
})

test('reusing a failed candidate tries a second measured direct path before either relay', async t => {
  const { options, history, events } = await pairedFixture(t)
  const ranking = [
    { route: 'ipv6', path_kind: 'direct', rtt: 100 },
    { route: 'xtcp', path_kind: 'direct', rtt: 160 },
    { route: 'hub', path_kind: 'relay', rtt: 95 },
  ]
  const socket = await dialPaired({ ...options, reuse: 'ipv6', ranking,
    relay: (signal, probe) => { if (probe) throw Error('no_address'); return options.relay(signal) },
    xtcp: signal => Object.assign(options.xtcp(signal), { pathInfo: { path_kind: 'direct' } }),
  })
  t.after(() => socket.destroy())
  assert.equal(history.lastRoute, 'xtcp')
  assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['ipv6', 'xtcp'])
})

test('three echoes reject a single spike while preserving two-echo compatibility and reporting spread', async () => {
  const ping = i => [22, 461, 23][i]
  assert.deepEqual(await sampleLatency(3, ping), { rtt: 23, rtt_spread_ms: 439, rtt_samples: 3 })
  assert.deepEqual(await sampleLatency(undefined, ping), { rtt: 241.5, rtt_spread_ms: 439, rtt_samples: 2 })
  await assert.rejects(sampleLatency(3, i => i === 2 ? undefined : 20), /timeout/)
})

test('a fresh ICE pair must also confirm the full gain before replacing TURN', async () => {
  const samples = []
  const direct = { pathInfo: { path_kind: 'direct', local_type: 'host', remote_type: 'srflx' } }
  let rtt = 20
  const current = { route: 'webrtc', measure: async () => rtt,
    pathInfo: { path_kind: 'relay', local_type: 'relay', remote_type: 'host' } }
  const check = () => fastestCarrier({
    routes: ['webrtc'], signal: new AbortController().signal,
    current,
    prepare: async () => direct, measure: async () => 25,
    onMeasure: (route, rtt, info) => samples.push([route, rtt, info.path_kind]),
    onFailure: assert.fail,
  })
  assert.equal((await check()).socket, undefined)
  assert.equal(current.pendingSwitch, undefined)
  rtt = 125
  assert.equal((await check()).socket, undefined)
  assert.equal((await check()).socket, direct)
  assert.deepEqual(samples, Array(3).fill(['webrtc', 25, 'direct']))
})

test('a cached direct timeout still allows the next ranked route before Hub', async t => {
  const { options, history, events } = await pairedFixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ranking = [
    { route: 'xtcp', path_kind: 'direct', rtt: 55 },
    { route: 'frp', path_kind: 'relay', rtt: 60 },
    { route: 'hub', path_kind: 'relay', rtt: 90 },
  ]
  const pending = dialPaired({ ...options, reuse: 'xtcp', ranking, xtcp: () => new Promise(() => {}) })
  t.mock.timers.tick(8000)
  const socket = await pending
  t.after(() => socket.destroy())
  assert.equal(history.lastRoute, 'frp')
  assert.deepEqual(events.filter(e => e.event === 'route.start').map(e => e.route), ['xtcp', 'frp'])
})

test('a cached comparison never dials or replaces a working connection', async t => {
  const { options, events } = await pairedFixture(t)
  const ranking = [{ route: 'xtcp', path_kind: 'direct', rtt: 50 }, { route: 'lan', path_kind: 'direct', rtt: 400 }]
  const result = await dialPaired({ ...options, reuse: 'xtcp', ranking,
    current: { route: 'lan', pathInfo: { path_kind: 'direct' }, replace: assert.fail } })
  assert.equal(result, undefined)
  assert.equal(events.some(e => e.event === 'route.start'), false)
  assert.equal(events.some(e => e.event === 'carrier.accept'), false)
})
