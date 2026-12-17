import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer } from 'node:net'
import { once } from 'node:events'
import { createRelayCertificate } from '../lib/relay-transport.js'
import { createPairedHost, dialPaired } from '../lib/paired-transport.js'
import { createMuxClient } from '../lib/relay-mux.js'
import { addresses, dialTargets, localSource, pairedRoutes } from '../lib/peer-paths.js'
import { frpRoutes } from '../lib/stcp.js'
import { isLanAddress, readBytes } from '../lib/lan-offer.js'

test('paired routes use only supported carriers and local address ranges', () => {
  assert.deepEqual(pairedRoutes, ['lan', 'ipv6', 'tailcat', 'webrtc', 'iroh', 'xtcp', 'frp', 'hub'])
  for (const address of ['10.0.0.1', '192.168.33.2', '172.16.0.5', '172.31.0.6', 'fd00::5', 'FC00::1']) {
    assert.equal(isLanAddress(address), true)
  }
  for (const address of ['0.0.0.0', '::', '127.0.0.1', '203.0.113.1', '172.32.0.1', 'fe80::1', 'fd00::1%en0', null]) {
    assert.equal(isLanAddress(address), false)
  }
})

test('direct endpoints exclude tunnel interfaces, loopback, external private subnets and scoped IPv6', () => {
  const interfaces = {
    en0: [{ address: '192.168.2.3', cidr: '192.168.2.3/24' }, { address: 'fd01::1', cidr: 'fd01::1/64' },
      { address: '2600::1', cidr: '2600::1/64' }, { address: 'fe80::1%en0', cidr: 'fe80::1%en0/64' }],
    utun2: [{ address: '10.0.1.2', cidr: '10.0.1.2/24' }],
    wg0: [{ address: '2600::2', cidr: '2600::2/64' }],
    tailscale0: [{ address: '10.2.0.1', cidr: '10.2.0.1/16' }],
    lo0: [{ address: '127.0.0.1', cidr: '127.0.0.1/8', internal: true }],
  }
  const local = addresses('lan', interfaces)
  assert.equal(local.length, 2)
  assert.equal(localSource('lan', '192.168.2.254', local), '192.168.2.3')
  assert.equal(localSource('lan', 'fd01::2', local), 'fd01::1')
  for (const address of ['192.168.3.1', '10.0.1.5', 'fd02::2', '127.0.0.1', '8.8.8.8', 'localhost']) {
    assert.equal(localSource('lan', address, local), undefined)
  }
  assert.deepEqual(addresses('ipv6', interfaces).map(i => i.address), ['2600::1'])
  const ipv6 = addresses('ipv6', interfaces)
  assert.equal(localSource('ipv6', '2400::2', ipv6), '2600::1')
  for (const address of ['::1', 'fd01::5', 'fe80::2%en0', '::ffff:127.0.0.1', '2001:db8::2']) {
    assert.equal(localSource('ipv6', address, ipv6), undefined)
  }
})

const vpnInterfaces = {
  en0: [{ address: '192.168.1.5', cidr: '192.168.1.5/24' }],
  utun3: [{ address: '10.8.0.1', cidr: '10.8.0.1/32' }, { address: 'fd10::1', cidr: 'fd10::1/64' }],
  ppp0: [{ address: '172.22.4.7', cidr: '172.22.4.7/23' }],
}
const remote = { address: '192.168.44.8', port: 43210 }
const routeOutput = (name, destination = remote.address, flags = 'UP,HOST,DONE,STATIC') =>
  `destination: ${destination}\n  interface: ${name}\n      flags: <${flags}>\n`

test('LAN keeps on-link candidates and binds routed peers to the selected VPN interface', async () => {
  const signal = new AbortController().signal
  const calls = []
  const targets = await dialTargets('lan', [
    { address: '192.168.1.20', port: 1234 }, remote, { address: 'fd20::4', port: 5678 },
  ], signal, vpnInterfaces, (address, received) => {
    assert.equal(received, signal)
    calls.push(address)
    return address === remote.address ? routeOutput('ppp0') : routeOutput('utun3', 'fd20::', 'UP,DONE,STATIC')
  })
  assert.deepEqual(calls, [remote.address, 'fd20::4'])
  assert.deepEqual(targets, [
    { host: '192.168.1.20', port: 1234, localAddress: '192.168.1.5' },
    { host: remote.address, port: remote.port, localAddress: '172.22.4.7' },
    { host: 'fd20::4', port: 5678, localAddress: 'fd10::1' },
  ])
})

test('LAN rejects default routes, non-VPN gateways, missing interfaces and failed lookups', async () => {
  const signal = new AbortController().signal
  const resolve = lookup => dialTargets('lan', [remote], signal, vpnInterfaces, lookup)
  for (const output of ['', routeOutput('ppp0', 'default'), routeOutput('ppp0', '0.0.0.0'),
    routeOutput('en0'), routeOutput('ppp1'), routeOutput('ppp0', '192.168.44.0', 'UP,REJECT'),
    routeOutput('ppp0', '192.168.44.0', 'UP,BLACKHOLE')]) {
    assert.deepEqual(await resolve(() => output), [])
  }
  assert.deepEqual(await resolve(() => { throw Error('timeout') }), [])
  const controller = new AbortController()
  await assert.rejects(dialTargets('lan', [remote], controller.signal, vpnInterfaces, () => {
    controller.abort()
    throw Error('cancelled')
  }), { name: 'AbortError' })
})

test('VPN lookups are limited to valid paired LAN endpoints', async () => {
  let calls = 0
  const resolve = (route, endpoints) => dialTargets(route, endpoints, new AbortController().signal, vpnInterfaces,
    () => { calls++; return routeOutput('ppp0') })
  assert.deepEqual(await resolve('lan', [{ ...remote, port: 0 }, { ...remote, address: '127.0.0.1' },
    { ...remote, address: '203.0.113.5' }, { ...remote, address: 'localhost' }]), [])
  assert.deepEqual(await resolve('ipv6', [remote]), [])
  await assert.rejects(resolve('lan', Array(5).fill(remote)), /negotiation/)
  assert.equal(calls, 0)
})

test('XTCP and STCP use independent names, secrets and loopback ports', () => {
  const profile = { target: 'remote', secret: 'stcp-key', xtcp_secret: 'xtcp-key' }
  const { proxies } = frpRoutes(profile, 1234, false, 1235)
  assert.equal(proxies.length, 2)
  for (const [i, type] of ['stcp', 'xtcp'].entries()) {
    const { visitors: [visitor] } = frpRoutes(profile, 2000, true, i ? 2000 : undefined)
    assert.equal(proxies[i].type, type)
    assert.equal(proxies[i].localPort, 1234 + i)
    assert.equal(proxies[i].name, visitor.serverName)
    assert.equal(visitor.type, type)
    assert.equal(visitor.secretKey, type + '-key')
    assert.equal(visitor.bindAddr, '127.0.0.1')
  }
  assert.equal(frpRoutes(profile, 1234, false).proxies.length, 1)
})

async function trip(t, preferred, expected, options = {}) {
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const stop = new AbortController()
  const lease = { lease_id: 'D'.repeat(32), viewer_id: 'v', authority: 'example.localhost:4400',
    expires_at: Date.now() + 60000, grant_hash: 'a'.repeat(43), paths: true, ...options }
  const events = []
  const log = (event, data) => events.push([event, data.route, data.reason])
  const received = []
  const target = createPairedHost({ certificate: host, signal: stop.signal, peer: () => viewer, log,
    target: { accept(_info, stream, route) { received.push(route); stream.pipe(stream) } } })
  assert.equal(target.add(lease), true)
  const servers = []
  async function listener(route) {
    const server = createServer(raw => void target.accept(raw, lease.lease_id, route))
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server.address().port
  }
  const probe = await listener('probe')
  const hub = await listener('hub')
  const xtcp = await target.listen(0, 'xtcp')
  const history = {}
  const client = createMuxClient(signal => dialPaired({
    peer: host, certificate: viewer, lease, signal, preferred, history, log,
    relay: (signal, negotiate) => connect({ host: '127.0.0.1', port: negotiate ? probe : hub, signal }),
    xtcp: signal => connect({ host: '127.0.0.1', port: xtcp, signal }),
  }))
  t.after(() => { client.close(); stop.abort(); for (const server of servers) server.close() })
  await client.ready()
  assert.equal(history.lastRoute, expected, JSON.stringify(events))
  const stream = await client.open(stop.signal)
  const bytes = Buffer.alloc(128 * 1024, 42)
  stream.write(bytes)
  assert.deepEqual(await readBytes(stream, bytes.length), bytes)
  assert.deepEqual(received, [expected])
  assert.equal(events.filter(([event]) => event === 'carrier.accept').length, 1)
  return events
}

test('Hub-only policy wins even when the viewer requests XTCP', async t => {
  const events = await trip(t, 'xtcp', 'hub', { hub_only: true })
  assert.deepEqual(events.filter(([event]) => event === 'route.start').map(([, route]) => route), ['hub'])
})

test('XTCP loopback handoff admits a single pinned carrier', t => trip(t, 'xtcp', 'xtcp'))

test('an older host skips unsupported preferred paths and still serves the paired Web', async t => {
  const events = await trip(t, 'tailcat', 'hub', { paths: undefined })
  assert.ok(events.some(([event, route, reason]) => event === 'route.skipped' && route === 'tailcat' && reason === 'unsupported'))
})

test('failed private negotiation falls back to the encrypted Hub', async t => {
  const saved = process.env.DSH_BRIDGE_GO_BIN
  process.env.DSH_BRIDGE_GO_BIN = '/nonexistent/bridge-go'
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_BRIDGE_GO_BIN
    else process.env.DSH_BRIDGE_GO_BIN = saved
  })
  const events = await trip(t, 'webrtc', 'hub')
  assert.ok(events.some(([event, route]) => event === 'route.fallback' && route === 'webrtc'))
})

for (const route of (process.env.DSH_BRIDGE_TEST_PATHS || '').split(',').filter(Boolean)) {
  test('encrypted probe and native stream round-trip over ' + route, { timeout: 18000 }, t => trip(t, route, route))
}
