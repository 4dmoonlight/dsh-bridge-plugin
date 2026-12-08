// Viewer profiles contain a system tunnel interface and paired private addresses.
import { spawn } from 'node:child_process'
import { createHash, randomBytes, verify, X509Certificate } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { HELLO_SIZE, localVpnAddress } from './lan-offer.js'
import { isPrivateVpnAddress, isSystemVpnInterface, systemVpnServices, verifySystemVpnRoute } from './system-vpn-policy.js'

const profileId = /^[a-z][a-z0-9-]{0,31}$/
const serviceUuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

export function vpnProfiles(stateDirectory) {
  const root = join(stateDirectory, 'vpn')
  let dirs
  try { dirs = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const profiles = []
  for (const dir of dirs) {
    if (!dir.isDirectory() || !profileId.test(dir.name)) continue
    try {
      const directory = join(root, dir.name)
      const { label, mode, interface: iface, serviceId, targets, allowPrivateRoutes } = JSON.parse(readFileSync(join(directory, 'profile.json'), 'utf8'))
      if (typeof label !== 'string' || !label.trim() || label.length > 80) continue
      const profile = { id: dir.name, label, directory }
      if (mode === 'system') Object.assign(profile, { mode, interface: iface, serviceId, targets, allowPrivateRoutes })
      profiles.push(profile)
    } catch { /* An unfinished local profile does not belong in the selector. */ }
  }
  return profiles.sort((a, b) => a.label.localeCompare(b.label))
}

function verifiedPort(bytes, hello, fingerprint) {
  try {
    if (bytes.length > 4096) throw Error()
    const { port, expires, cert, signature } = JSON.parse(bytes)
    const now = Date.now()
    if (!Number.isInteger(port) || port < 1024 || port > 65535 ||
        !Number.isSafeInteger(expires) || expires <= now || expires > now + 15000) throw Error()
    const certificate = new X509Certificate(Buffer.from(cert, 'base64url'))
    if (createHash('sha256').update(certificate.raw).digest('hex') !== fingerprint ||
        now < Date.parse(certificate.validFrom) - 300000 || now >= Date.parse(certificate.validTo)) throw Error()
    const fields = Buffer.alloc(10)
    fields.writeUInt16BE(port)
    fields.writeBigUInt64BE(BigInt(expires), 2)
    if (!verify('sha256', Buffer.concat([hello, fields]), certificate.publicKey, Buffer.from(signature, 'base64url'))) throw Error()
    return port
  } catch { throw Error('invalid_vpn_offer') }
}

// Apple's nc -O -b uses IP_BOUND_IF/IPV6_BOUND_IF before connect(). It fails
// if the interface vanishes; -n and a numeric address keep DNS off this path.
export function scopedVpnSocket(iface, address, port, signal) {
  const child = spawn('/usr/bin/nc', [isIP(address) === 6 ? '-6' : '-4', '-n', '-O', '-b', iface, '-G', '3', address, String(port)],
    { stdio: ['pipe', 'pipe', 'ignore'], signal })
  const socket = Duplex.from({ readable: child.stdout, writable: child.stdin })
  socket.on('error', () => {})
  child.once('error', () => socket.destroy(Error('vpn_unavailable')))
  child.once('close', code => { if (code !== 0) socket.destroy(Error('vpn_unavailable')) })
  socket.once('close', () => child.kill())
  return socket
}

export function vpnDialer(profile, peer, { checkRoute = verifySystemVpnRoute, connect = scopedVpnSocket, listServices = systemVpnServices } = {}) {
  if (!profile) return
  return async (signal, negotiate) => {
    signal.throwIfAborted()
    const address = profile.targets?.[peer.fingerprint]
    let iface = profile.interface
    const serviceId = profile.serviceId
    if (profile.mode !== 'system' || !/^[a-f0-9]{64}$/.test(peer.fingerprint) ||
        !isSystemVpnInterface(iface) || !isPrivateVpnAddress(address) ||
        (serviceId !== undefined && (typeof serviceId !== 'string' || !serviceUuid.test(serviceId)))) throw Error('vpn_profile_setup')
    const hello = Buffer.alloc(HELLO_SIZE)
    hello.write('DLN2')
    randomBytes(32).copy(hello, 4)
    hello.write(address, 36, 'ascii')
    const offer = await negotiate(hello)
    signal.throwIfAborted()
    const services = await listServices({ strict: true })
    signal.throwIfAborted()
    if (serviceId !== undefined) {
      const matches = services.filter(service => service.id.toUpperCase() === serviceId.toUpperCase())
      if (matches.length !== 1 || !isSystemVpnInterface(matches[0].interface)) throw Error('vpn_interface_unavailable')
      iface = matches[0].interface
      if (services.some(service => service !== matches[0] && service.interface === iface)) throw Error('vpn_interface_unavailable')
    } else if (services.some(service => service.interface === iface)) {
      // A named VPN now owns this formerly unidentified interface number.
      throw Error('vpn_profile_setup')
    }
    await checkRoute(iface, address, { allowPrivateRoutes: profile.allowPrivateRoutes === true })
    signal.throwIfAborted()
    const port = verifiedPort(offer, hello, peer.fingerprint)
    return connect(iface, address, port, signal)
  }
}

// Preserve an administrator's interface restriction when upgrading a 0.2.1 host.
// Only the interface matters. Listening ports are always allocated per offer.
export function vpnAddressFor(directory, address, interfaces = networkInterfaces) {
  let config
  try { config = JSON.parse(readFileSync(join(directory, 'vpn-lan.json'), 'utf8')) }
  catch (err) { if (err.code === 'ENOENT') return localVpnAddress(address, interfaces); throw Error('invalid_vpn_lan') }
  if (typeof config?.interface !== 'string' || !config.interface) throw Error('invalid_vpn_lan')
  return localVpnAddress(address, () => ({ selected: interfaces()[config.interface] || [] }))
}
