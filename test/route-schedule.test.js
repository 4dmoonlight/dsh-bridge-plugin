import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createRouteSchedule } from '../lib/route-schedule.js'

function setup(t, check = () => {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const starts = []
  const schedule = createRouteSchedule({
    signal: controller.signal, now: Date.now,
    check() {
      starts.push(Date.now())
      return check()
    },
  })
  return { ...schedule, starts, abort: () => controller.abort(), tick: ms => t.mock.timers.tick(ms) }
}

test('foreground checks require more than a minute and reset the ten-minute timer', async t => {
  const { claim, unstable, starts, tick } = setup(t)
  unstable()
  assert.equal(claim(), true)
  tick(60_000)
  assert.equal(claim(), false)
  tick(1)
  assert.equal(claim(), true)
  tick(599_999)
  assert.deepEqual(starts, [])
  tick(1)
  assert.deepEqual(starts, [660_001])
  await settle()
  tick(600_000)
  assert.deepEqual(starts, [660_001, 1_260_001])
})

test('unstable signals coalesce at the first allowed tick and failed checks stay scheduled', async t => {
  const { claim, unstable, starts, tick } = setup(t, () => { throw Error('network down') })
  claim()
  unstable()
  tick(60_000)
  unstable()
  assert.deepEqual(starts, [])
  tick(1)
  assert.deepEqual(starts, [60_001])
  tick(60_000)
  assert.equal(claim(), false)
  tick(500)
  unstable()
  unstable()
  assert.equal(starts.length, 1)
  tick(1)
  assert.equal(starts.length, 2)
  assert.ok(starts[1] - starts[0] > 60_000)
  await settle()
  tick(600_000)
  assert.equal(starts.length, 3)
})

test('an in-flight check excludes dials and defers a burst of instability until it settles', async t => {
  const pending = Promise.withResolvers()
  const { claim, unstable, starts, tick, abort } = setup(t, () => pending.promise)
  claim()
  tick(600_000)
  unstable()
  tick(600_000)
  unstable()
  assert.equal(claim(), false)
  assert.deepEqual(starts, [600_000])
  pending.reject(Error('lost connection'))
  await settle()
  tick(1)
  assert.equal(starts.length, 2)
  abort()
  await settle()
  tick(600_000)
  assert.equal(starts.length, 2)
})

test('long checks keep the next ten-minute deadline anchored to their start', async t => {
  const pending = Promise.withResolvers()
  const { claim, starts, tick } = setup(t, () => pending.promise)
  claim()
  tick(600_000)
  tick(120_000)
  pending.resolve()
  await settle()
  tick(479_999)
  assert.deepEqual(starts, [600_000])
  tick(1)
  assert.deepEqual(starts, [600_000, 1_200_000])
})

test('closing a view cancels queued checks and ignores future requests', t => {
  const { claim, unstable, starts, tick, abort } = setup(t)
  claim()
  unstable()
  abort()
  tick(600_000)
  assert.equal(claim(), false)
  unstable()
  tick(600_000)
  assert.deepEqual(starts, [])
})
