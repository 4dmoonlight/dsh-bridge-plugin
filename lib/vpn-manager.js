// VPN settings belong to the physical DSH owner on the viewing Mac.
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPrivateVpnAddress, isSystemVpnInterface, systemVpnInterfaces, systemVpnServices } from './system-vpn-policy.js'

const writer = fileURLToPath(new URL('./vpn-tools/store-profile.pl', import.meta.url))
const fingerprint = /^[a-f0-9]{64}$/
function error(code, status = 400) { return Object.assign(Error(code), { status }) }

async function checkDirectory(path, forbiddenMode) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & forbiddenMode)) throw error('vpn_profile_permissions', 403)
}

function save(directory, revision, profile) {
  // The system helper holds the profile lock across the revision check and atomic rename,
  // including when separate DSH processes open the same state directory.
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/perl', [writer, directory], { timeout: 5000 }, (err) => {
      if (!err) return resolve({ ok: true })
      if (err.code === 2) return reject(error('vpn_profile_conflict', 409))
      if (err.code === 3) return reject(error('vpn_profile_busy', 409))
      reject(error('vpn_save_failed', 500))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ revision, profile }))
  })
}

async function connectedInterfaces() {
  const [interfaces, services] = await Promise.all([systemVpnInterfaces(), systemVpnServices()])
  return interfaces.flatMap(iface => {
    const named = services.filter(s => s.interface === iface)
    if (named.length > 1) return []
    return named.length ? named : [{ id: '', name: '', interface: iface }]
  })
}

export async function manageVpnProfile(directory, body, saving, listInterfaces = connectedInterfaces) {
  const { id, label, revision, targets } = body
  if (!saving && id === '') {
    return { id: 'vpn-' + randomBytes(5).toString('hex'), label: '', revision: '', mode: 'system', interface: '', serviceId: '', interfaces: await listInterfaces(), targets: {} }
  }
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) throw error('invalid_vpn_profile')
  const root = join(directory, 'vpn')
  const local = join(root, id)
  if (saving) {
    if (typeof label !== 'string' || !label.trim() || label.length > 80 || /[\x00-\x1f\x7f]/.test(label) || typeof revision !== 'string' || revision.length > 80) throw error('invalid_vpn_profile')
    if (body.allowPrivateRoutes !== undefined && typeof body.allowPrivateRoutes !== 'boolean') throw error('invalid_vpn_profile')
    if (!isSystemVpnInterface(body.interface)) throw error('vpn_interface_unavailable')
    const selected = (await listInterfaces()).find(s => s.interface === body.interface)
    if (!selected || selected.id !== (body.serviceId ?? '')) throw error('vpn_interface_unavailable')
    if (!targets || typeof targets !== 'object' || Array.isArray(targets)) throw error('invalid_vpn_targets')
    const rows = Object.entries(targets)
    if (!rows.length || rows.length > 64 || !rows.every(([pin, address]) => fingerprint.test(pin) && isPrivateVpnAddress(address))) throw error('invalid_vpn_targets')
    await mkdir(root, { recursive: true, mode: 0o700 })
    await checkDirectory(root, 0o022)
    await mkdir(local, { recursive: true, mode: 0o700 })
    await checkDirectory(local, 0o077)
    return save(local, revision, {
      label: label.trim(), mode: 'system', interface: selected.interface,
      ...(selected.id && { serviceId: selected.id }), ...(body.allowPrivateRoutes && { allowPrivateRoutes: true }),
      targets, revision: randomUUID(),
    })
  }
  let previous
  try {
    await checkDirectory(root, 0o022)
    await checkDirectory(local, 0o077)
    previous = JSON.parse(await readFile(join(local, 'profile.json'), 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') throw error('vpn_profile_missing', 404)
    throw err.status ? err : error('vpn_read_failed', 500)
  }
  const system = previous.mode === 'system'
  const savedTargets = (system ? previous.targets : previous.details?.targets) || {}
  const interfaces = await listInterfaces()
  const serviceId = system && typeof previous.serviceId === 'string' ? previous.serviceId : ''
  const active = serviceId && interfaces.find(s => s.id === serviceId)
  return { id, label: previous.label, revision: previous.revision || 'legacy', mode: system ? 'system' : 'legacy',
    interface: active ? active.interface : system ? previous.interface : '', serviceId, interfaces,
    ...(system && previous.allowPrivateRoutes === true && { allowPrivateRoutes: true }),
    targets: Object.fromEntries(Object.entries(savedTargets).filter(([pin, address]) => fingerprint.test(pin) && typeof address === 'string')) }
}
