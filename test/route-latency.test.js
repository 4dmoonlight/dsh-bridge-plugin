import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fastestCarrier } from '../lib/route-latency.js'
import { createRelayCertificate } from '../lib/relay-transport.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { createMuxClient } from '../lib/relay-mux.js'
import { readBytes } from '../lib/lan-offer.js'
import { vpnDialer } from '../lib/vpn.js'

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

test('pinned paths including VPN and Hub are measured separately, switching drains old streams', { timeout: 18000 }, async t => {
  for (const name of ['DSH_BRIDGE_GO_BIN', 'DSH_BRIDGE_IROH_BIN']) {
    const old = process.env[name]
    process.env[name] = '/nonexistent/test-helper'
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old })
  }
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const stop = new AbortController()
  const lease = { lease_id: 'D'.repeat(32), viewer_id: 'v', authority: 'example.localhost:4400',
    expires_at: Date.now() + 60000, grant_hash: 'a'.repeat(43), paths: true, latency: true }
  const events = [], received = []
  const log = (event, fields) => events.push({ event, ...fields })
  const target = createPairedHost({ certificate: host, signal: stop.signal, peer: () => viewer, log,
    addressFor: () => '127.0.0.1',
    target: { accept(_info, stream, route) { received.push(route); stream.pipe(stream) } } })
  t.after(() => stop.abort())
  target.add(lease)
  const listener = async route => {
    const server = createServer(raw => void target.accept(raw, lease.lease_id, route))
    server.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    return server.address().port
  }
  const hub = await listener('hub'), probe = await listener('probe')
  const frp = await target.listen(0), xtcp = await target.listen(0, 'xtcp')
  const tcp = (port, signal) => connect({ host: '127.0.0.1', port, signal })
  const history = {}
  const dial = (signal, current) => dialPaired({
    peer: host, certificate: viewer, lease, signal, current, history, log,
    relay: (s, negotiate) => tcp(negotiate ? probe : hub, s),
    xtcp: s => tcp(xtcp, s), stcp: s => tcp(frp, s),
    vpn: vpnDialer({ mode: 'system', interface: 'utun3', targets: { [host.fingerprint]: '10.0.0.2' } }, host,
      { listServices: async () => [], checkRoute() {}, connect: (_iface, _ip, port, s) => tcp(port, s) }),
  })
  const mux = createMuxClient(dial)
  t.after(() => mux.close())
  await mux.ready()
  const measured = events.filter(e => e.event === 'route.measured')
  for (const route of ['hub', 'frp', 'xtcp', 'vpn']) {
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
