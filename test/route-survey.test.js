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
    route_preview: true, retry_ms: 52001, hub_rtt_ms: 57, recommended_route: 'lan',
    routes: [{ route: 'iroh', rtt_ms: 1, path_kind: 'unknown' },
      { route: 'lan', rtt_ms: 1, path_kind: 'direct' }, { route: 'hub', rtt_ms: 57, path_kind: 'relay' }],
  })
  now = 60000
  assert.equal(survey.begin(), undefined)
  assert.equal(survey.begin(true), undefined)
  assert.equal(survey.winner().route, 'lan')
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

test('the latency list stays ordered while the cached recommendation favors direct paths', () => {
  const survey = createRouteSurvey(() => 0)
  const scan = survey.begin()
  scan.onMeasure('hub', 17)
  scan.onMeasure('frp', 14)
  scan.onMeasure('webrtc', 20, { path_kind: 'direct', local_type: 'srflx', remote_type: 'srflx',
    private_address: 'not-public', ice_rtt_ms: 25, rtt_samples: 3, rtt_spread_ms: 11 })
  scan.onMeasure('xtcp', 24, { path_kind: 'direct' })
  scan.finish()
  const snapshot = survey.snapshot()
  assert.deepEqual(snapshot.routes.map(p => p.route), ['frp', 'hub', 'webrtc', 'xtcp'])
  assert.equal(snapshot.recommended_route, 'webrtc')
  assert.equal(survey.winner().route, 'webrtc')
  assert.deepEqual(survey.ranked().map(p => p.route), ['webrtc', 'xtcp', 'frp', 'hub'])
  assert.ok(!JSON.stringify(snapshot).includes('not-public'))
  assert.equal(survey.winner().ice_rtt_ms, 25)
})

test('recommendations use stability and keep direct WebRTC as a close LAN backup', () => {
  const direct = { path_kind: 'direct', local_type: 'host', remote_type: 'host', rtt_samples: 3 }
  function compare(lanSpread) {
    const survey = createRouteSurvey(() => 0)
    const scan = survey.begin()
    scan.onMeasure('hub', 1)
    scan.onMeasure('ipv6', 5, { rtt_samples: 3, rtt_spread_ms: 4 })
    scan.onMeasure('webrtc', 7, { ...direct, rtt_spread_ms: 0 })
    scan.onMeasure('lan', 12, { rtt_samples: 3, rtt_spread_ms: lanSpread })
    scan.finish()
    return survey
  }
  const close = compare(16)
  assert.deepEqual(close.ranked().map(p => p.route), ['lan', 'webrtc', 'ipv6', 'hub'])
  assert.deepEqual(close.snapshot().routes.map(p => p.rtt_ms), [1, 5, 7, 12])
  assert.equal(close.winner().rtt_ms, 12)
  assert.equal(compare(100).winner().route, 'webrtc')
})

test('one extreme spike has a bounded effect and TURN never receives the direct WebRTC preference', () => {
  const survey = createRouteSurvey(() => 0)
  const scan = survey.begin()
  scan.onMeasure('webrtc', 4, { path_kind: 'relay', local_type: 'host', remote_type: 'relay' })
  scan.onMeasure('lan', 6, { rtt_samples: 3, rtt_spread_ms: 5000 })
  scan.onMeasure('ipv6', 70)
  scan.finish()
  assert.deepEqual(survey.ranked().map(p => p.route), ['lan', 'ipv6', 'webrtc'])
})

test('a survey exposes only safe reasons for unmeasured routes, cleared on the next scan', () => {
  let now = 0
  const survey = createRouteSurvey(() => now)
  const scan = survey.begin()
  scan.onRouteFailure('lan', 'no_address')
  scan.onRouteFailure('iroh', 'timeout')
  scan.onRouteFailure('webrtc', 'timeout')
  scan.onMeasure('webrtc', 27)
  scan.onRouteFailure('webrtc', 'closed')
  scan.onRouteFailure('xtcp', 'private-error')
  scan.onRouteFailure('private-route', 'timeout')
  scan.finish()
  assert.deepEqual(survey.snapshot().route_failures, [
    { route: 'lan', reason: 'no_address' },
    { route: 'iroh', reason: 'timeout' },
    { route: 'xtcp', reason: 'unavailable' },
  ])
  assert.equal(survey.snapshot().routes[0].rtt_ms, 27)
  now = 60001
  const next = survey.begin()
  next.onMeasure('iroh', 11)
  next.finish()
  assert.equal(survey.snapshot().route_failures, undefined)
})
