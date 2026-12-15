import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectionId, connectionLog, failureReason } from '../lib/connection-log.js'
import { createConnectionReporter } from '../lib/connection-reporter.js'

test('connection reports use redacted fields and stable IDs after a lost acknowledgement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-report-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sent = []
  const reporter = createConnectionReporter(async body => {
    sent.push(body)
    if (sent.length === 1) throw Error('lost response')
    return { ok: true }
  }, '1.2.3')
  t.after(() => reporter.close())
  const log = connectionLog(dir, undefined, reporter.add)
  const secret = 'private-fixture-value'
  const routes = ['lan', 'ipv6', 'tailcat', 'xtcp', 'webrtc', 'iroh', 'frp', 'hub']
  for (const route of routes) {
    log('route.failed', { route, leaseId: secret, token: secret, url: secret, reason: 'no_address', elapsed: 4.5 })
  }
  log('invalid.' + secret)
  await reporter.flush()
  assert.equal(sent.length, 0)
  reporter.enable(true)
  await reporter.flush()
  log('host.ready')
  await reporter.flush()
  await reporter.flush()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].version, '1.2.3')
  assert.deepEqual(sent[0].events.map(row => row.route), routes)
  assert.deepEqual(sent[1].events.slice(0, routes.length), sent[0].events)
  assert.equal(sent[1].events.at(-1).event, 'host.ready')
  assert.ok(!JSON.stringify(sent).includes(secret))
  assert.equal(sent[0].events[0].connection_id, connectionId(secret))
  assert.equal(sent[0].events[0].elapsed_ms, 5)
  log('route.measured', { route: 'hub', leaseId: secret, rtt: 16.7, url: secret })
  await reporter.flush()
  assert.equal(sent[2].events[0].rtt_ms, 17)
  assert.equal(sent[2].events[0].event, 'route.measured')
  assert.ok(!JSON.stringify(sent[2]).includes(secret))
  for (const code of ['helper_missing', 'no_address', 'negotiation', 'unsupported']) {
    assert.equal(failureReason(Error(code)), code)
  }
  assert.equal(failureReason({ code: 'ETIMEDOUT' }), 'timeout')
})

test('old Hubs, queue overload, concurrent flushes and identity disposal are isolated', async () => {
  const batches = []
  let acknowledge
  const reporter = createConnectionReporter(body => {
    batches.push(body.events)
    return new Promise(resolve => { acknowledge = resolve })
  })
  reporter.add({ event: 'host.retry' })
  reporter.enable(false)
  reporter.add({ event: 'host.retry' })
  reporter.enable(true)
  await reporter.flush()
  assert.equal(batches.length, 0)
  for (let i = 0; i < 300; i++) reporter.add({ event: 'route.failed', elapsed_ms: i })
  const first = reporter.flush()
  await reporter.flush()
  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 16)
  assert.equal(batches[0][0].elapsed_ms, 44)
  reporter.close()
  acknowledge(null)
  await first
  reporter.add({ event: 'host.ready' })
  await reporter.flush()
  assert.equal(batches.length, 1)
})

test('only traffic-capable Hubs get byte deltas even around retries or a capability downgrade', async t => {
  const sent = []
  let fail = false
  const reporter = createConnectionReporter(async body => {
    sent.push(body.events)
    if (fail) throw Error('offline')
    return { ok: true }
  })
  t.after(() => reporter.close())
  const usage = { event: 'route.traffic', route: 'hub', upload_bytes: 1, download_bytes: 2 }
  reporter.add(usage)
  reporter.add({ event: 'host.ready' })
  reporter.enable(true)
  reporter.add(usage)
  await reporter.flush()
  assert.deepEqual(sent[0].map(e => e.event), ['host.ready'])
  reporter.enable(true, true)
  reporter.add(usage)
  reporter.add({ event: 'view.opened' })
  fail = true
  await reporter.flush()
  fail = false
  await reporter.flush()
  assert.equal(sent[1][0].event, 'route.traffic')
  assert.deepEqual(sent[1], sent[2])
  reporter.add(usage)
  reporter.add({ event: 'route.measured' })
  fail = true
  const pending = reporter.flush()
  reporter.enable(true, false)
  await pending
  fail = false
  await reporter.flush()
  assert.deepEqual(sent.at(-1).map(e => e.event), ['route.measured'])
})

test('path diagnostics omit candidate details and gracefully downgrade to the old batch schema', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-report-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const batches = []
  const reporter = createConnectionReporter(async body => { batches.push(body.events); return { ok: true } })
  t.after(() => reporter.close())
  const log = connectionLog(dir, undefined, reporter.add)
  const sample = { route: 'webrtc', leaseId: 'private', rtt: 29, path_kind: 'direct',
    rtt_spread_ms: 12, rtt_samples: 3, local_type: 'srflx', remote_type: 'host', ice_rtt_ms: 26, address: 'private' }
  log('route.measured', sample)
  reporter.enable(true, true, true)
  log('route.selected', sample)
  await reporter.flush()
  assert.equal(batches[0][0].path_kind, 'direct')
  assert.equal(batches[0][0].rtt_samples, 3)
  assert.equal(batches[0][0].rtt_spread_ms, 12)
  assert.equal(batches[0][1].path_kind, 'direct')
  assert.equal(batches[0][1].rtt_samples, undefined)
  log('route.measured', sample)
  reporter.enable(true, true)
  await reporter.flush()
  assert.equal(batches[1][0].rtt_ms, 29)
  assert.doesNotMatch(JSON.stringify(batches[1]), /path_kind|rtt_samples|rtt_spread_ms/)
  assert.doesNotMatch(JSON.stringify(batches), /private|srflx|ice_rtt_ms|remote_type/)
})
