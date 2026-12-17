import { execFile } from 'node:child_process'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { isLanAddress } from './lan-offer.js'

const run = promisify(execFile)
const tunnel = /^(?:ppp|utun|tun|tap|wg|tailscale)\d+$/

async function routeTo(address, signal) {
  if (process.platform !== 'darwin') return ''
  const family = isIP(address) === 4 ? '-inet' : '-inet6'
  const { stdout } = await run('/sbin/route', ['-n', 'get', family, address],
    { signal, timeout: 500, maxBuffer: 8192 })
  return stdout
}

// Only the viewer may use a routed VPN address. Never advertise additional
// listeners or follow a default (including split-default) route to a peer.
export async function vpnSource(address, interfaces, signal, lookup = routeTo) {
  if (!isLanAddress(address)) return
  const family = isIP(address)
  const sources = Object.entries(interfaces).filter(([name]) => tunnel.test(name))
    .flatMap(([name, records]) => (records || [])
      .filter(item => !item.internal && isIP(item.address) === family && isLanAddress(item.address))
      .map(item => ({ name, address: item.address })))
  if (!sources.length) return

  let route
  try { route = await lookup(address, signal) }
  catch { signal.throwIfAborted(); return }
  const destination = /^\s*destination:\s*(\S+)/m.exec(route)?.[1]
  const device = /^\s*interface:\s*(\S+)/m.exec(route)?.[1]
  const flags = /^\s*flags:\s*<([^>]+)>/m.exec(route)?.[1].split(',') || []
  if (!isLanAddress(destination) || isIP(destination) !== family || !flags.includes('UP') ||
      flags.includes('REJECT') || flags.includes('BLACKHOLE')) return
  return sources.find(source => source.name === device)?.address
}
