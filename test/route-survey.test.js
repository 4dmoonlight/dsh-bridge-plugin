import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRouteSurvey } from '../lib/route-survey.js'

test('one survey ranks raw RTTs before rounding, shares the winner and strictly enforces the one-minute gap', async () => {
  let now = 0
  const survey = createRouteSurvey(() => now)
  const scan = survey.begin()
  const pending = survey.pending
  scan.onMeasure('hub', 57)
  scan.onMeasure('lan', 0.94)
  scan.onMeasure('iroh', 0.62)
  scan.onMeasure('frp', NaN)
  assert.equal(survey.begin(true), undefined)
  assert.equal(survey.snapshot(), undefined)
  now = 8000
  scan.finish()
  await pending
  assert.deepEqual(survey.snapshot(), {
    route_preview: true, retry_ms: 52001, hub_rtt_ms: 57,
    routes: [{ route: 'iroh', rtt_ms: 1 }, { route: 'lan', rtt_ms: 1 }, { route: 'hub', rtt_ms: 57 }],
  })
  now = 60000
  assert.equal(survey.begin(), undefined)
  assert.equal(survey.begin(true), undefined)
  assert.equal(survey.winner().route, 'iroh')
  now++
  assert.equal(survey.winner(), undefined)
  assert.equal(survey.snapshot().retry_ms, 0)
  now = 600000
  assert.equal(survey.snapshot(), undefined)
  assert.ok(survey.begin())
})

test('a legacy ping or failure before any data path was probed never forces an automatic open onto Hub', () => {
  for (const outcome of [{ ping: true }, { attempted: false }]) {
    const survey = createRouteSurvey(() => 0)
    const scan = survey.begin()
    if (outcome.ping) scan.onMeasure('hub', 51)
    scan.finish(outcome)
    assert.equal(survey.winner(), undefined)
    assert.equal(survey.begin(), undefined)
    assert.ok(survey.begin(true))
  }
})

test('invalidation cancels pending measurements, drops late results and preserves the cooldown', async () => {
  let now = 0
  const survey = createRouteSurvey(() => now)
  const scan = survey.begin()
  const ready = survey.pending
  survey.invalidate()
  await ready
  assert.ok(scan.signal.aborted)
  scan.onMeasure('lan', 7)
  scan.finish()
  assert.deepEqual(survey.snapshot(), { routes: [], retry_ms: 60001 })
  assert.equal(survey.begin(true), undefined)
  now = 60001
  assert.equal(survey.snapshot(), undefined)
  const next = survey.begin()
  next.onMeasure('hub', 9)
  next.finish()
  assert.equal(survey.winner().route, 'hub')
})
