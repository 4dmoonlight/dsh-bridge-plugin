import assert from 'node:assert/strict'
import test from 'node:test'
import { tailcatPairingHandler } from '../lib/mobile-pairing.js'

const identity = { instanceId: 'fixture', name: 'fixture', pairingCode: 'sample', pairingTicket: 'sample-ticket' }
const invitation = { address: 'tc-fixture', port: 1234, key: 'sample-key', proof: 'sample-proof', expiresAt: 12345 }

function fixture() {
  const state = { ...identity, enabled: true, manualLanUrl: 'https://direct.example.test', relayUrl: 'https://relay.example.test' }
  const deps = {
    getState: () => state,
    transport: { openPairingWindow: async ttl => { assert.equal(ttl, 120); return invitation } },
    pairingPayload(source, port) {
      assert.deepEqual(source, identity)
      assert.equal(port, 0)
      return { payload: { instanceId: source.instanceId, ticket: source.pairingTicket } }
    },
    pairingText: JSON.stringify,
    renderQr(text) {
      assert.deepEqual(JSON.parse(text), { instanceId: identity.instanceId, ticket: identity.pairingTicket, tailcat: { version: 1, ...invitation } })
      return '<svg></svg>'
    },
    sendJson: (_res, status, body) => ({ status, body }),
  }
  const call = () => tailcatPairingHandler(deps)({}, { setHeader(key, value) { assert.equal(key, 'cache-control'); assert.equal(value, 'no-store') } })
  return { state, deps, call }
}

test('Tailcat QR uses the live ticket without including or changing saved routes', async () => {
  const { state, call } = fixture()
  const before = { ...state }
  assert.deepEqual(await call(), { status: 200, body: { ok: true, svg: '<svg></svg>' } })
  assert.deepEqual(state, before)
})

test('a disabled service, denied policy or disabled Tailcat never opens a pairing window', async () => {
  for (const [patch, status] of [[{ enabled: false }, 409], [{ pairingPolicy: 'deny' }, 403], [{ tailcatEnabled: false }, 503]]) {
    const { state, deps, call } = fixture()
    Object.assign(state, patch)
    deps.transport.openPairingWindow = () => assert.fail('unexpected pairing window')
    assert.equal((await call()).status, status)
  }
})

test('a ticket rotated during QR generation is never displayed', async () => {
  const { state, deps, call } = fixture()
  deps.renderQr = async () => { state.pairingTicket = 'replacement'; return '<svg></svg>' }
  const response = await call()
  assert.equal(response.body.error.code, 'mobile_pairing_changed')
  assert.equal(response.body.svg, undefined)
})
