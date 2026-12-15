import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { frpRoutes, observeXtcp } from '../lib/stcp.js'

test('the XTCP visitor has no implicit second visitor and no configured fallback', () => {
  const profile = { target: 'fixture', secret: 'stcp', xtcp_secret: 'xtcp', fallbackTo: 'other' }
  const { visitors } = frpRoutes(profile, 4000, true, 4000)
  assert.equal(visitors.length, 1)
  assert.equal(visitors[0].type, 'xtcp')
  assert.equal(visitors[0].serverName, 'bridge-p2p')
  assert.equal(Object.hasOwn(visitors[0], 'fallbackTo'), false)
})

test('an open listener, NAT preparation or a failed attempt cannot establish a direct path', () => {
  const output = new EventEmitter()
  const info = observeXtcp(output)
  for (const line of ['visitor started', 'nathole prepare success', 'get natHoleRespMsg',
    'make hole error', 'establishing nat hole connection unsuccessful', 'open tunnel timeout']) {
    output.emit('data', Buffer.from(line + '\n'))
    assert.deepEqual(info, { path_kind: 'unknown' })
  }
  output.emit('error', Error('stdout closed'))
  assert.deepEqual(info, { path_kind: 'unknown' })
})

test('XTCP evidence survives every chunk boundary and exposes only the classification', () => {
  const line = Buffer.from('[I] [xtcp.go:291] establishing nat hole connection successful, sid [fixture], remoteAddr [example.test]\n')
  for (let i = 0; i <= line.length; i++) {
    const output = new EventEmitter()
    const info = observeXtcp(output)
    output.emit('data', line.subarray(0, i))
    output.emit('data', line.subarray(i))
    assert.deepEqual(info, { path_kind: 'direct' })
  }
})
