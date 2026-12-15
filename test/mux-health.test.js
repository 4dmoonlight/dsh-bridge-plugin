import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, constants } from 'node:http2'
import { Duplex, PassThrough } from 'node:stream'
import test from 'node:test'
import { acceptMux, createMuxClient } from '../lib/relay-mux.js'

function carrier(name) {
  const left = new PassThrough(), right = new PassThrough()
  const socket = Duplex.from({ readable: left, writable: right })
  const host = Duplex.from({ readable: right, writable: left })
  socket.on('error', () => {})
  host.on('error', () => {})
  acceptMux(host, stream => stream.on('data', bytes => stream.write(name + ':' + bytes)))
  return socket
}

async function echo(stream) {
  const received = once(stream, 'data')
  stream.write('request')
  return String((await received)[0])
}

test('a probe cancelled alongside its CONNECT frame does not take down the host', { timeout: 5000 }, async t => {
  const socket = carrier('host')
  const session = connect('http://dsh', { createConnection: () => socket })
  t.after(() => { session.destroy(); socket.destroy() })
  await once(session, 'connect')
  const open = () => session.request({ ':method': 'CONNECT', ':authority': 'dsh' }, { endStream: false })
  for (let i = 0; i < 5; i++) {
    const cancelled = open()
    cancelled.on('error', () => {})
    cancelled.close(constants.NGHTTP2_CANCEL)
  }
  const live = open()
  assert.equal(await echo(live), 'host:request')
  live.close()
})

test('HTTP/2 RTT is scoped to the carrier and switching drains the old streams without replay', { timeout: 5000 }, async t => {
  const first = carrier('old'), second = carrier('new')
  const events = []
  const client = createMuxClient(() => first, {
    onConnected: () => events.push('connected'), onUnstable: () => events.push('unstable'),
  })
  t.after(() => client.close())
  assert.equal(client.connected(), false)
  await client.ready()
  assert.equal(client.connected(), true)
  const rtt = await client.measure()
  assert.ok(Number.isFinite(rtt) && rtt >= 0)
  assert.equal(client.latency(), rtt)
  const oldRequest = new AbortController()
  const old = await client.open(oldRequest.signal)
  assert.equal(await echo(old), 'old:request')
  assert.equal(client.replace(second), true)
  assert.equal(client.latency(), undefined)
  const current = await client.open(new AbortController().signal)
  assert.equal(await echo(current), 'new:request')
  assert.equal(await echo(old), 'old:request')
  const drained = once(first, 'close')
  oldRequest.abort()
  await drained
  assert.equal(await echo(current), 'new:request')
  client.close()
  await once(second, 'close')
  assert.equal(client.connected(), false)
  assert.deepEqual(events, ['connected', 'connected'])
})

test('a dropped carrier signals once, and concurrent reconnects cannot be overwritten by a late switch', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers(), reconnect = Promise.withResolvers()
  const first = carrier('first')
  let dials = 0, connected = 0, unstable = 0
  const client = createMuxClient(() => ++dials === 1 ? first : reconnect.promise, {
    onConnected() { connected++ },
    onUnstable() { unstable++; closed.resolve() },
  })
  t.after(() => client.close())
  await client.ready()
  first.destroy()
  await closed.promise
  assert.equal(client.connected(), false)
  const ready = Promise.all([client.ready(), client.ready()])
  const late = carrier('late')
  assert.equal(client.replace(late), false)
  assert.equal(late.destroyed, true)
  reconnect.resolve(carrier('reconnected'))
  await ready
  assert.equal(await echo(await client.open(new AbortController().signal)), 'reconnected:request')
  assert.equal(dials, 2)
  assert.equal(connected, 2)
  assert.equal(unstable, 1)
  client.close()
  assert.equal(client.replace(carrier('closed')), false)
})

test('a fresh comparison can bypass cached RTT, and late PING results cannot affect a replacement', { timeout: 5000 }, async t => {
  const first = carrier('old')
  const client = createMuxClient(() => first, { onUnstable() { assert.fail('retired path') } })
  t.after(() => client.close())
  const stream = await client.open(new AbortController().signal)
  await echo(stream)
  let finish
  t.mock.method(stream.session, 'ping', callback => { finish = callback; return true })
  const initial = client.measure()
  finish(null, 20)
  assert.equal(await initial, 20)
  const pending = client.measure({ fresh: true })
  assert.equal(client.replace(carrier('new')), true)
  assert.equal(await pending, undefined)
  finish(Error('late'))
  assert.equal(client.latency(), undefined)
  assert.equal(await echo(stream), 'old:request')
  const closed = once(first, 'close')
  client.close()
  await closed
})

test('a route check shares a heartbeat but records only the batch median or mean', { timeout: 5000 }, async t => {
  let unstable = 0
  const client = createMuxClient(() => carrier('host'), { onUnstable() { unstable++ } })
  t.after(() => client.close())
  const stream = await client.open(new AbortController().signal)
  const acks = []
  t.mock.method(stream.session, 'ping', callback => { acks.push(callback); return true })
  const initial = client.measure()
  acks.shift()(null, 20)
  assert.equal(await initial, 20)

  const heartbeat = client.measure({ fresh: true })
  const batch = client.measure({ fresh: true, samples: 3 })
  assert.equal(client.measure({ fresh: true, samples: 3 }), batch)
  assert.equal(acks.length, 1)
  for (const ms of [20, 22, 600]) {
    assert.equal(client.latency(), 20)
    acks.shift()(null, ms)
    await Promise.resolve()
  }
  assert.deepEqual(await batch, { rtt: 22, rtt_samples: 3, rtt_spread_ms: 580 })
  assert.equal(await heartbeat, 22)
  assert.equal(await client.measure(), 22)
  assert.equal(client.latency(), 22)

  const slow = client.measure({ fresh: true, samples: 2 })
  const concurrent = client.measure()
  acks.shift()(null, 500)
  await Promise.resolve()
  acks.shift()(null, 521)
  assert.deepEqual(await slow, { rtt: 510.5, rtt_samples: 2, rtt_spread_ms: 21 })
  assert.equal(await concurrent, 510.5)
  assert.equal(client.latency(), 510.5)
  assert.equal(unstable, 0)
  assert.equal(acks.length, 0)
})

test('a batch timeout discards partial samples and ignores the late ACK', { timeout: 5000 }, async t => {
  let unstable = 0, pings = 0, ack
  const client = createMuxClient(() => carrier('host'), { onUnstable() { unstable++ } })
  t.after(() => client.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stream = await client.open(new AbortController().signal)
  t.mock.method(stream.session, 'ping', callback => { pings++; ack = callback; return true })
  const batch = client.measure({ fresh: true, samples: 3 })
  ack(null, 24)
  await Promise.resolve()
  assert.equal(pings, 2)
  t.mock.timers.tick(3000)
  assert.equal(await batch, undefined)
  assert.equal(unstable, 1)
  ack(null, 25)
  await Promise.resolve()
  assert.equal(client.latency(), undefined)
  assert.equal(pings, 2)
  assert.equal(unstable, 1)
})

test('retiring a carrier cancels a batch and its shared heartbeat without raising an alarm', { timeout: 5000 }, async t => {
  let unstable = 0, pings = 0, ack
  const client = createMuxClient(() => carrier('old'), { onUnstable() { unstable++ } })
  t.after(() => client.close())
  const stream = await client.open(new AbortController().signal)
  t.mock.method(stream.session, 'ping', callback => { pings++; ack = callback; return true })
  const batch = client.measure({ fresh: true, samples: 3 })
  const heartbeat = client.measure()
  ack(null, 24)
  await Promise.resolve()
  assert.equal(pings, 2)
  assert.equal(client.replace(carrier('new')), true)
  assert.equal(await batch, undefined)
  assert.equal(await heartbeat, undefined)
  ack(null, 25)
  await Promise.resolve()
  assert.equal(pings, 2)
  assert.equal(client.latency(), undefined)
  assert.equal(unstable, 0)
})

test('heartbeats share measurements, respect the minute boundary and report sustained spikes or timeout', { timeout: 5000 }, async t => {
  let now = 0, unstable = 0, pings = 0, delay = 40
  const client = createMuxClient(() => carrier('host'), { onUnstable() { unstable++ } })
  t.after(() => client.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const stream = await client.open(new AbortController().signal)
  t.mock.method(stream.session, 'ping', callback => {
    pings++
    if (delay !== null) callback(null, delay)
    return true
  })
  function advance(ms) { now += ms; t.mock.timers.tick(ms) }
  assert.equal(await client.measure(), 40)
  advance(60_000)
  assert.equal(await client.measure(), 40)
  assert.equal(pings, 1)
  delay = 200
  advance(5000)
  assert.equal(client.latency(), 200)
  assert.equal(unstable, 0)
  advance(65_000)
  assert.equal(unstable, 1)
  delay = null
  advance(65_000)
  const pending = client.measure()
  assert.equal(pings, 4)
  advance(3000)
  assert.equal(await pending, undefined)
  assert.equal(unstable, 2)
  advance(65_000)
  const last = client.measure()
  client.close()
  assert.equal(await last, undefined)
  advance(100_000)
  assert.equal(pings, 5)
  assert.equal(unstable, 2)
})
