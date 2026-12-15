import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { connectionId, connectionLog } from '../lib/connection-log.js'
import { readBytes } from '../lib/lan-offer.js'
import { createPairedHost } from '../lib/paired-transport.js'
import { createRelayController } from '../lib/relay-control.js'
import { binaryCarrier, receiveBinary } from '../lib/relay-mux.js'
import { createRelayCertificate } from '../lib/relay-transport.js'
import { createViewTraffic, MAX_TRAFFIC_BYTES } from '../lib/traffic.js'

test('traffic reports per-route deltas each minute, including streams draining on the previous route', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const rows = []
  const meter = createViewTraffic('lease', (event, data) => rows.push({ event, ...data }))
  const first = new EventEmitter(), second = new EventEmitter()
  const up = new EventEmitter(), down = new EventEmitter()
  meter.track('hub', first, second)
  first.emit('data', Buffer.alloc(123))
  second.emit('data', Buffer.alloc(300))
  t.mock.timers.tick(59_999)
  assert.equal(rows.length, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(rows, [{ event: 'route.traffic', route: 'hub', leaseId: 'lease', uploadBytes: 123, downloadBytes: 300 }])
  t.mock.timers.tick(60_000)
  assert.equal(rows.length, 1)
  meter.track('webrtc', up, down)
  second.emit('data', Buffer.alloc(10))
  up.emit('data', Buffer.alloc(15))
  down.emit('data', Buffer.alloc(60))
  meter.close()
  meter.close()
  first.emit('data', Buffer.alloc(500))
  t.mock.timers.tick(60_000)
  assert.deepEqual(meter.snapshot(), { upload_bytes: 138, download_bytes: 370 })
  assert.deepEqual(rows.slice(1), [
    { event: 'route.traffic', route: 'hub', leaseId: 'lease', uploadBytes: 0, downloadBytes: 10 },
    { event: 'route.traffic', route: 'webrtc', leaseId: 'lease', uploadBytes: 15, downloadBytes: 60 },
  ])
})

test('traffic log splits large deltas, allows only numeric byte counts and anonymizes leases', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-traffic-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rows = []
  const log = connectionLog(dir, undefined, row => rows.push(row))
  const leaseId = 'fixture-private-lease'
  const meter = createViewTraffic(leaseId, log)
  const browser = new EventEmitter()
  meter.track('iroh', browser, new EventEmitter())
  browser.emit('data', { byteLength: MAX_TRAFFIC_BYTES + 1 })
  meter.close()
  const fields = { route: 'lan', leaseId, downloadBytes: 12, reason: 'timeout', rtt: 14, token: leaseId, device: leaseId }
  for (const uploadBytes of [-1, 3.1, MAX_TRAFFIC_BYTES + 1, '40', null]) log('route.traffic', { ...fields, uploadBytes })
  log('route.traffic', { ...fields, uploadBytes: 0, downloadBytes: 0 })
  log('route.traffic', { ...fields, uploadBytes: 0 })
  const data = await readFile(join(dir, 'connections.jsonl'), 'utf8')
  assert.ok(!data.includes(leaseId))
  assert.deepEqual(data.trim().split('\n').map(line => JSON.parse(line)), rows)
  assert.deepEqual(rows.map(row => [row.upload_bytes, row.download_bytes]), [[2 ** 40, 0], [1, 0], [0, 12]])
  for (const row of rows) {
    assert.equal(row.connection_id, connectionId(leaseId))
    assert.deepEqual(Object.keys(row).sort(), ['component', 'connection_id', 'download_bytes', 'event', 'level', 'route', 'ts', 'upload_bytes'])
  }
})

test('paired views meter only browser data and forget the previous login on sign-out', { timeout: 10000 }, async t => {
  const [host, viewer] = await Promise.all([createRelayCertificate(), createRelayCertificate()])
  const stop = new AbortController()
  const target = createPairedHost({
    certificate: host, peer: () => viewer, signal: stop.signal,
    target: { accept(_info, stream) { stream.on('data', bytes => stream.write(Buffer.alloc(bytes.length * 2))) } },
  })
  // Loop back only the Hub's binary WebSocket envelope. Certificate pins,
  // lease admission, HTTP/2 streams and browser TCP sockets remain real.
  class LocalHub extends EventTarget {
    readyState = 1
    bufferedAmount = 0
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    receive(data) {
      setImmediate(() => this.dispatchEvent(new MessageEvent('message', { data })))
    }
    send(data) {
      if (this.peer) {
        const bytes = Buffer.from(data)
        setImmediate(() => { if (!this.peer.destroyed) receiveBinary(this.peer, bytes) })
        return
      }
      const { lease_id } = JSON.parse(data)
      this.peer = binaryCarrier(bytes => this.receive(Uint8Array.from(bytes).buffer), () => this.close())
      void target.accept(this.peer, lease_id)
      this.receive('{"type":"connected"}')
    }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      this.peer?.destroy()
      this.dispatchEvent(new Event('close'))
    }
  }
  const original = globalThis.WebSocket
  globalThis.WebSocket = LocalHub
  t.after(() => { globalThis.WebSocket = original })
  const pin = { device_id: 'host', fingerprint: host.fingerprint }
  const events = []
  const relay = createRelayController({}, {
    peer: () => pin, trust: () => pin, certificate: () => viewer,
    log: (event, data) => events.push({ event, ...data }),
  })
  t.after(() => { relay.close(); stop.abort() })
  async function view(key, size) {
    const leaseId = key.repeat(32)
    const { entry_url } = await relay.open({ hub: 'https://hub.fixture.test' }, 'host', async request => {
      const info = { ...request, lease_id: leaseId, viewer_id: 'viewer', expires_at: Date.now() + 60_000,
        mux: true, fingerprint: host.fingerprint, account_fingerprint: host.fingerprint }
      assert.ok(target.add(info))
      return info
    }, async () => target.closeLease(leaseId))
    const browser = connect(Number(new URL(entry_url).port), '127.0.0.1')
    browser.on('error', () => {})
    t.after(() => browser.destroy())
    browser.write(Buffer.alloc(size))
    await readBytes(browser, size * 2)
  }
  await view('a', 128)
  await view('b', 500)
  const active = relay.diagnostics('host')
  assert.equal(active.upload_bytes, 628)
  assert.equal(active.download_bytes, 1256)
  assert.equal(active.connection_id, connectionId('b'.repeat(32)))
  assert.ok(Number.isFinite(active.rtt_ms))
  relay.closeViews('host')
  assert.equal(relay.diagnostics('host').upload_bytes, 500)
  await view('c', 27)
  relay.signOut()
  assert.equal(relay.diagnostics('host'), undefined)
  const count = events.length
  await settle()
  assert.equal(events.length, count)
  assert.deepEqual(events.filter(e => e.event === 'route.traffic').map(e => [e.route, e.uploadBytes, e.downloadBytes]), [
    ['hub', 128, 256], ['hub', 500, 1000], ['hub', 27, 54],
  ])
})
