import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { isPrivateVpnAddress } from './lan-offer.js'

export { isPrivateVpnAddress }

const exec = promisify(execFile)
function command(file, args, input) {
  const result = exec(file, args, { env: { LC_ALL: 'C' }, timeout: 1500, maxBuffer: 2 * 1024 * 1024 })
  if (input !== undefined) {
    // A short-lived scutil can exit before stdin drains. execFile reports its status.
    result.child.stdin.on('error', () => {})
    result.child.stdin.end(input)
  }
  return result
}
const routePolicy = () => Error('vpn_route_policy')
const unavailable = () => Error('vpn_interface_unavailable')

export function isSystemVpnInterface(name) {
  return typeof name === 'string' && /^(?:utun|ppp)[0-9]{1,6}$/.test(name)
}

// Keep the tunnel's own addresses and point-to-point peer. A host route to
// either is necessary for the interface itself and does not redirect a subnet.
function tunnels(ifconfig) {
  const result = new Map()
  let addresses
  for (const line of ifconfig.split('\n')) {
    if (/^\S/.test(line)) {
      addresses = undefined
      const header = /^(\w+): flags=\w+<([^>]+)>/.exec(line)
      if (!header) continue
      const flags = header[2].split(',')
      if (['UP', 'RUNNING', 'POINTOPOINT'].every(flag => flags.includes(flag))) {
        addresses = new Set()
        result.set(header[1], addresses)
      }
    } else if (addresses) {
      const ips = /^\s+inet6?\s+(\S+)(?:\s+-->\s+(\S+))?/.exec(line)
      if (ips) for (const ip of ips.slice(1)) if (ip) addresses.add(ip.split('%')[0].toLowerCase())
    }
  }
  return result
}

export async function systemVpnInterfaces({ platform = process.platform, run = command } = {}) {
  if (platform !== 'darwin') return []
  try { return [...tunnels((await run('/sbin/ifconfig', ['-a'])).stdout).keys()].filter(isSystemVpnInterface) }
  catch { return [] }
}

// --nc list supplies the service UUID/name/state without loading passwords.
// Use IP state for that UUID; provider configurations and extended VPN status
// are neither required nor exposed. Some third-party tunnels have no SC service.
export async function systemVpnServices({ platform = process.platform, run = command, strict = false } = {}) {
  if (platform !== 'darwin') return []
  const scutil = '/usr/sbin/scutil'
  let listing
  try {
    const result = await run(scutil, ['--nc', 'list'])
    if (result.stderr?.trim() || !result.stdout.startsWith('Available network connection services in the current set')) throw unavailable()
    listing = result.stdout
  } catch {
    if (strict) throw unavailable()
    return []
  }
  const connected = listing.split('\n').filter(row => /^\s*\*?\s*\(Connected\)\s+/i.test(row))
  const services = await Promise.all(connected.map(async row => {
    const fields = /^\s*\*?\s*\(Connected\)\s+([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\s+[^"]+"(.+)"\s*\[[^\]]+\]\s*$/i.exec(row)
    if (!fields || /[\x00-\x1f\x7f]/.test(fields[2])) {
      if (strict) throw unavailable()
      return
    }
    const [, uuid, name] = fields
    const key = 'State:/Network/Service/' + uuid
    try {
      const state = await run(scutil, [], 'show ' + key + '/IPv4\nshow ' + key + '/IPv6\nquit\n')
      if (state.stderr?.trim()) throw unavailable()
      const devices = new Set(Array.from(state.stdout.matchAll(/^  InterfaceName : (\S+)[ \t]*$/gm), m => m[1]))
      const [iface] = devices
      if (devices.size > 1) throw unavailable()
      if (isSystemVpnInterface(iface)) return { id: uuid.toUpperCase(), name: name.slice(0, 160), interface: iface }
    } catch {
      if (strict) throw unavailable()
    }
  }))
  const mapped = services.filter(Boolean)
  const unique = mapped.filter(service => !mapped.some(other => service !== other && (service.interface === other.interface || service.id === other.id)))
  if (strict && unique.length !== mapped.length) throw unavailable()
  return unique
}

function isTunnelRoute(device, live) {
  return live.has(device) || isSystemVpnInterface(device) || /^(?:tun|tap|ipsec)\d+$/.test(device)
}

function interfaceLocal(destination, endpoints) {
  const [address, mask] = destination.toLowerCase().split('/')
  const ip = address.split('%')[0]
  if (/^fe[89ab][0-9a-f]:/.test(ip) && (mask === undefined || Number(mask) >= 10)) return true
  if (/^169\.254(?:\.|$)/.test(ip) && (mask === undefined || Number(mask) >= 16)) return true
  return endpoints?.has(ip) && (mask === undefined || mask === (isIP(ip) === 6 ? '128' : '32'))
}

// Darwin abbreviates trailing zero octets in IPv4 routing-table prefixes.
function privateRoute(destination) {
  const parts = destination.split('/')
  if (parts.length > 2 || (parts.length === 2 && !/^\d{1,3}$/.test(parts[1]))) return false
  const [network, mask] = parts
  if (isIP(network) === 6) {
    const bits = Number(mask ?? 128)
    return isPrivateVpnAddress(network) && bits >= 7 && bits <= 128
  }
  const octets = network.split('.')
  if (octets.length > 4) return false
  const address = octets.concat(Array(4 - octets.length).fill('0')).join('.')
  if (!isPrivateVpnAddress(address)) return false
  const minimum = { 10: 8, 172: 12, 192: 16 }[octets[0]]
  const bits = Number(mask ?? octets.length * 8)
  return bits >= minimum && bits <= 32
}

// Darwin marks interface-scoped routes with uppercase I (RTF_IFSCOPE).
// Inspect the table: testing just the default or a few public addresses can
// miss split defaults (two /1s), more specific prefixes, or another active VPN.
function checkTable(table, live, privateInterface) {
  const rows = table.trimEnd().split('\n')
  const header = rows.findIndex(row => /^Destination\s+Gateway\s+Flags\s+Netif\b/.test(row))
  if (header < 0) throw routePolicy()
  for (const row of rows.slice(header + 1)) {
    if (!row.trim()) continue
    const [destination, , flags, device] = row.trim().split(/\s+/)
    if (!device || !flags) throw routePolicy()
    if (!flags.includes('U') || /[Imb]/.test(flags)) continue
    if (!isTunnelRoute(device, live)) continue
    if (interfaceLocal(destination, live.get(device))) continue
    if (device === privateInterface && privateRoute(destination)) continue
    throw routePolicy()
  }
}

async function routeInterface(run, family, address, scope) {
  const args = ['-n', 'get', family === 6 ? '-inet6' : '-inet']
  if (scope) args.push('-ifscope', scope)
  const absent = result => !result.stdout?.trim() && result.stderr?.trim() === 'route: writing to routing socket: not in table'
  let result
  try { result = await run('/sbin/route', [...args, address]) }
  catch (error) {
    if (Number.isInteger(error.code) && absent(error)) return null
    throw routePolicy()
  }
  // On Darwin a lookup with no matching route can *succeed* with this diagnostic.
  if (absent(result)) return null
  if (result.stderr.trim()) throw routePolicy()
  const iface = /^\s*interface:\s+(\w+)\s*$/m.exec(result.stdout)?.[1]
  const flags = /^\s*flags:\s*<([^>]+)>\s*$/m.exec(result.stdout)?.[1].split(',')
  if (!iface || !flags?.includes('UP')) throw routePolicy()
  if (flags.includes('REJECT') || flags.includes('BLACKHOLE')) throw routePolicy()
  return iface
}

export async function verifySystemVpnRoute(iface, address, { platform = process.platform, run = command, allowPrivateRoutes = false } = {}) {
  if (platform !== 'darwin' || !isSystemVpnInterface(iface) || !isPrivateVpnAddress(address)) throw unavailable()
  let live
  try { live = tunnels((await run('/sbin/ifconfig', ['-a'])).stdout) }
  catch { throw unavailable() }
  if (!live.has(iface)) throw unavailable()

  const family = isIP(address)
  try {
    // These lookups only read the kernel routing socket; no traffic or DNS queries are sent.
    const [inet, inet6, default4, default6, ordinary, scoped] = await Promise.all([
      run('/usr/sbin/netstat', ['-rn', '-f', 'inet']),
      run('/usr/sbin/netstat', ['-rn', '-f', 'inet6']),
      routeInterface(run, 4, 'default'), routeInterface(run, 6, 'default'),
      routeInterface(run, family, address), routeInterface(run, family, address, iface),
    ])
    if (!(default4 || default6) || [default4, default6].some(device => device && isTunnelRoute(device, live))) throw routePolicy()
    const privateInterface = allowPrivateRoutes === true ? iface : null
    if (ordinary && ordinary !== privateInterface && isTunnelRoute(ordinary, live)) throw routePolicy()
    checkTable(inet.stdout, live, privateInterface)
    checkTable(inet6.stdout, live, privateInterface)
    if (scoped !== iface) throw unavailable()
  } catch (error) {
    if (error.message === 'vpn_interface_unavailable') throw error
    throw routePolicy()
  }
}
