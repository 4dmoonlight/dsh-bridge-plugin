import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { manageVpnProfile } from '../lib/vpn-manager.js'

const pin = 'b'.repeat(64)
const input = { id: 'office', label: 'Office', revision: '', interface: 'utun3', targets: { [pin]: '10.20.30.40' } }
const list = async () => [{ id: '', name: '', interface: 'utun3' }, { id: '', name: '', interface: 'ppp0' }]
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-vpn-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('system profiles persist only interface and pinned targets and reject concurrent stale changes', async t => {
  const root = await directory(t)
  await manageVpnProfile(root, { ...input, password: 'fixture-password', psk: 'fixture-key' }, true, list)
  const path = join(root, 'vpn/office/profile.json')
  assert.equal((await stat(path)).mode & 0o777, 0o600)
  const previous = await manageVpnProfile(root, { id: 'office' }, false, list)
  assert.deepEqual(previous, { ...input, revision: previous.revision, mode: 'system', serviceId: '', interfaces: await list() })
  assert.doesNotMatch(await readFile(path, 'utf8'), /fixture-password|fixture-key/)
  await assert.rejects(manageVpnProfile(root, input, true, list), /vpn_profile_conflict/)
  const edits = await Promise.allSettled(['One', 'Two'].map(label => manageVpnProfile(root, { ...previous, label }, true, list)))
  assert.equal(edits.filter(x => x.status === 'fulfilled').length, 1)
  assert.match(edits.find(x => x.status === 'rejected').reason.message, /vpn_profile_(busy|conflict)/)
  const current = await manageVpnProfile(root, { id: 'office' }, false, list)
  assert.notEqual(current.revision, previous.revision)
  assert.ok(['One', 'Two'].includes(current.label))
})

test('legacy profile preserves local peer mappings without returning obsolete account details or choosing a tunnel', async t => {
  const root = await directory(t)
  const path = join(root, 'vpn/office')
  await mkdir(path, { recursive: true, mode: 0o700 })
  await writeFile(join(path, 'profile.json'), JSON.stringify({ label: 'Office', details: {
    username: 'fixture-user', gateway: 'gw.example.test', targets: { [pin]: 'host.example.test' } } }))
  const old = await manageVpnProfile(root, { id: 'office' }, false, list)
  assert.deepEqual(old, { id: 'office', label: 'Office', revision: 'legacy', mode: 'legacy', interface: '', serviceId: '', interfaces: await list(),
    targets: { [pin]: 'host.example.test' } })
  await manageVpnProfile(root, { ...input, revision: old.revision }, true, list)
  const current = JSON.parse(await readFile(join(path, 'profile.json'), 'utf8'))
  assert.equal(current.mode, 'system')
  assert.deepEqual(current.targets, input.targets)
  assert.doesNotMatch(JSON.stringify(current), /fixture-user|gw.example.test|host.example.test/)
})

test('accepts only live tunnel interfaces and private numeric addresses', async t => {
  const root = await directory(t)
  for (const iface of ['en0', 'utun9']) {
    await assert.rejects(manageVpnProfile(root, { ...input, interface: iface }, true, list), /vpn_interface_unavailable/)
  }
  for (const address of ['127.0.0.1', 'studio.example.test', '203.0.113.2', 'fd00::1%en0']) {
    await assert.rejects(manageVpnProfile(root, { ...input, targets: { [pin]: address } }, true, list), /invalid_vpn_targets/)
  }
})

test('saves the verified service UUID, follows its new interface and refuses a reassigned selection', async t => {
  const root = await directory(t)
  const service = { id: '11111111-1111-4111-8111-111111111111', name: 'Office VPN', interface: 'utun3' }
  const named = async () => [service]
  await assert.rejects(manageVpnProfile(root, input, true, named), /vpn_interface_unavailable/)
  await manageVpnProfile(root, { ...input, serviceId: service.id }, true, named)
  const saved = JSON.parse(await readFile(join(root, 'vpn/office/profile.json'), 'utf8'))
  assert.equal(saved.serviceId, service.id)
  assert.ok(!JSON.stringify(saved).includes(service.name))
  service.interface = 'utun4'
  const edit = await manageVpnProfile(root, { id: 'office' }, false, named)
  assert.equal(edit.interface, 'utun4')
  assert.equal(edit.serviceId, service.id)
  const changed = async () => [{ ...service, id: '22222222-2222-4222-8222-222222222222' }]
  await assert.rejects(manageVpnProfile(root, edit, true, changed), /vpn_interface_unavailable/)
  assert.deepEqual(JSON.parse(await readFile(join(root, 'vpn/office/profile.json'), 'utf8')), saved)
})

test('private subnet routing is an explicit per-profile preference that can be cleared', async t => {
  const root = await directory(t)
  await manageVpnProfile(root, { ...input, allowPrivateRoutes: true }, true, list)
  const profile = await manageVpnProfile(root, { id: input.id }, false, list)
  assert.equal(profile.allowPrivateRoutes, true)
  await manageVpnProfile(root, { ...profile, allowPrivateRoutes: false }, true, list)
  assert.equal((await manageVpnProfile(root, { id: input.id }, false, list)).allowPrivateRoutes, undefined)
})
