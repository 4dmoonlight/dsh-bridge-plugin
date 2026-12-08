import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import test from 'node:test'
import { acceptMux, createMuxClient } from '../lib/relay-mux.js'
import { createRelayCertificate, peerFingerprint, relayClientTls, relayServerTls } from '../lib/relay-transport.js'
import { scopedVpnSocket, vpnDialer } from '../lib/vpn.js'

function offer(certificate, hello, port = 45001, expires = Date.now() + 8000) {
  const fields = Buffer.alloc(10)
  fields.writeUInt16BE(port)
  fields.writeBigUInt64BE(BigInt(expires), 2)
  return { port, expires, cert: certificate.publicCert,
    signature: certificate.signEndpoint(Buffer.concat([hello, fields])) }
}

test('only a fresh offer signed by the configured peer may dial its private IP and temporary port', async () => {
  const [peer, stranger] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const profile = { mode: 'system', interface: 'utun3', targets: { [peer.fingerprint]: 'fd00::5' } }
  const signal = new AbortController().signal
  let connections = 0
  const deps = { listServices: () => [], checkRoute(iface, ip) { assert.equal(iface, 'utun3'); assert.equal(ip, 'fd00::5') },
    connect(iface, ip, port, lifetime) {
      connections++
      assert.deepEqual([iface, ip, port, lifetime], ['utun3', 'fd00::5', 45001, signal])
      return 'stream'
    } }
  const dial = vpnDialer(profile, peer, deps)
  let captured, previous
  assert.equal(await dial(signal, hello => {
    previous = hello
    assert.equal(hello.length, 84)
    assert.equal(hello.toString('ascii', 0, 4), 'DLN2')
    assert.equal(hello.subarray(36).toString('ascii').replace(/\0+$/, ''), 'fd00::5')
    captured = offer(peer, hello)
    return Buffer.from(JSON.stringify(captured))
  }), 'stream')
  for (const invalid of [() => captured, hello => offer(stranger, hello),
    hello => offer(peer, hello, 23), hello => offer(peer, hello, 45001, Date.now() - 1),
    hello => offer(peer, hello, 45001, Date.now() + 30000), hello => ({ ...offer(peer, hello), port: 45002 })]) {
    await assert.rejects(dial(signal, hello => {
      assert.notDeepEqual(hello.subarray(4, 36), previous.subarray(4, 36))
      return Buffer.from(JSON.stringify(invalid(hello)))
    }), /invalid_vpn_offer/)
  }
  assert.equal(connections, 1)
})

test('legacy, missing targets and invalid addresses or interfaces never negotiate a connection', async () => {
  const peer = { fingerprint: 'a'.repeat(64) }
  const profile = { mode: 'system', interface: 'ppp0', targets: { [peer.fingerprint]: '10.0.0.1' } }
  assert.equal(vpnDialer(undefined, peer), undefined)
  for (const setup of [{ ...profile, mode: undefined }, { ...profile, targets: {} }, { ...profile, interface: 'en0' },
    { ...profile, serviceId: 'my-vpn' },
    ...['office.example', '127.0.0.1', '203.0.113.1', 'fd00::1%en0'].map(address => ({
      ...profile, targets: { [peer.fingerprint]: address }
    }))]) {
    await assert.rejects(vpnDialer(setup, peer)(new AbortController().signal, assert.fail), /vpn_profile_setup/)
  }
})

test('a saved service follows its live tunnel and refuses to use a reassigned interface', async () => {
  const peer = await createRelayCertificate()
  const id = '00000000-0000-4000-a000-000000000001'
  const otherId = '00000000-0000-4000-a000-000000000002'
  const profile = { mode: 'system', serviceId: id, interface: 'utun2', targets: { [peer.fingerprint]: '10.0.0.2' } }
  const signal = new AbortController().signal
  const negotiate = hello => Buffer.from(JSON.stringify(offer(peer, hello)))
  const checked = [], used = []
  let services = [{ id: id.toUpperCase(), interface: 'utun2' }]
  const dial = vpnDialer(profile, peer, { listServices: () => services,
    checkRoute: iface => checked.push(iface), connect: iface => used.push(iface) })
  await dial(signal, negotiate)
  services = [{ id: otherId, interface: 'utun2' }, { id, interface: 'utun8' }]
  await dial(signal, negotiate)
  for (const unavailable of [[], [services[0]], [...services, { id, interface: 'utun6' }],
    [...services, { id: otherId, interface: 'utun8' }]]) {
    services = unavailable
    await assert.rejects(dial(signal, negotiate), /vpn_interface_unavailable/)
  }
  assert.deepEqual(checked, ['utun2', 'utun8'])
  assert.deepEqual(used, checked)
  const manual = { ...profile }
  delete manual.serviceId
  services = [{ id: otherId, interface: manual.interface }]
  const reassigned = vpnDialer(manual, peer, { listServices: () => services, checkRoute: assert.fail, connect: assert.fail })
  await assert.rejects(reassigned(signal, negotiate), /vpn_profile_setup/)
  const unreadable = vpnDialer(manual, peer, { listServices({ strict }) {
    assert.equal(strict, true)
    throw Error('vpn_interface_unavailable')
  }, checkRoute: assert.fail, connect: assert.fail })
  await assert.rejects(unreadable(signal, negotiate), /vpn_interface_unavailable/)
})

test('a canceled or disallowed route never reaches the scoped socket', async () => {
  const host = await createRelayCertificate()
  const profile = { mode: 'system', interface: 'utun1', targets: { [host.fingerprint]: '192.168.8.1' } }
  const stop = new AbortController()
  const negotiate = hello => Buffer.from(JSON.stringify(offer(host, hello)))
  const blocked = vpnDialer(profile, host, { listServices: () => [], checkRoute() { throw Error('vpn_route_policy') }, connect: assert.fail })
  await assert.rejects(blocked(stop.signal, negotiate), /vpn_route_policy/)
  const interrupted = vpnDialer(profile, host, { listServices: () => [], checkRoute() { stop.abort() }, connect: assert.fail })
  await assert.rejects(interrupted(stop.signal, negotiate), { name: 'AbortError' })
})

for (const address of ['127.0.0.1', '::1']) {
  test('macOS scoped socket carries mutual TLS and HTTP/2 and fails closed without its interface on ' + address,
  { skip: process.platform !== 'darwin', timeout: 10000 }, async t => {
    const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
    const stop = new AbortController()
    const accepted = Promise.withResolvers()
    let count = 0
    const listener = createServer(raw => {
      count++
      relayServerTls(raw, host, true).then(tls => {
        assert.equal(peerFingerprint(tls), viewer.fingerprint)
        acceptMux(tls, stream => stream.pipe(stream))
        accepted.resolve()
      }).catch(accepted.reject)
    })
    listener.listen(0, address)
    await once(listener, 'listening')
    const port = listener.address().port
    t.after(() => { stop.abort(); listener.close() })
    const missing = scopedVpnSocket('no-such-if', address, port, stop.signal)
    await assert.rejects(relayClientTls(missing, host.fingerprint, viewer))
    assert.equal(count, 0)
    const raw = scopedVpnSocket('lo0', address, port, stop.signal)
    const mux = createMuxClient(() => relayClientTls(raw, host.fingerprint, viewer))
    t.after(() => mux.close())
    const stream = await mux.open(stop.signal)
    await accepted.promise
    const echo = once(stream, 'data')
    stream.write('scoped tunnel')
    assert.equal((await echo)[0].toString(), 'scoped tunnel')
    const closed = new Promise(resolve => raw.once('close', resolve))
    stop.abort()
    await closed
    assert.equal(count, 1)
  })
}
