// One pinned, lease-bound Hub connection supplies encrypted signaling only.
// Every candidate still has to prove its own identity before admission.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, connect, BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isLanAddress, offerFrame, readBytes } from './lan-offer.js'
import { vpnSource } from './vpn-route.js'
import { acceptMux, createMuxClient } from './relay-mux.js'
import { nativePath } from './transport-helper.js'
import { failureReason } from './connection-log.js'

export const peerPaths = ['lan', 'ipv6', 'tailcat', 'webrtc', 'iroh']
export const preferredPaths = [...peerPaths, 'xtcp', 'frp']
export const pairedRoutes = [...preferredPaths, 'hub']

export function probeBinding(binding) {
  return createHash('sha256').update('dsh-paths/1').update(binding).digest()
}

function write(stream, value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 32768 || stream.destroyed) throw Error('negotiation')
  stream.write(offerFrame(Buffer.from(value)))
}

async function read(stream) {
  const length = (await readBytes(stream, 2, 9500, 'negotiation')).readUInt16BE()
  if (!length || length > 32768) throw Error('negotiation')
  return (await readBytes(stream, length, 9500, 'negotiation')).toString('utf8')
}

async function readOffer(stream) {
  const offer = await read(stream)
  if (/^error:(helper_missing|no_address|unsupported)$/.test(offer)) throw Error(offer.slice(6))
  return offer
}

function eligible(route, address) {
  if (route === 'lan') return isLanAddress(address)
  return isIP(address) === 6 && !address.includes('%') && /^[23]/.test(address) && !/^2001:0*db8:/i.test(address)
}

export function addresses(route, interfaces = networkInterfaces()) {
  return Object.entries(interfaces)
    .filter(([name]) => !/^(utun|tun|tap|wg|tailscale|awdl|llw|docker|veth|vmnet|bridge)/i.test(name))
    .flatMap(([, records]) => records || [])
    .filter(item => !item.internal && item.cidr && eligible(route, item.address))
    .slice(0, 4)
}

// Prefer a directly attached subnet. Routed LAN candidates need a separate
// check against the viewer's VPN routes before we can dial them.
export function localSource(route, address, local = addresses(route)) {
  if (!eligible(route, address)) return
  const family = isIP(address) === 4 ? 'ipv4' : 'ipv6'
  for (const item of local) {
    if (isIP(item.address) !== isIP(address)) continue
    if (route === 'ipv6') return item.address
    const subnet = new BlockList()
    const prefix = Number(item.cidr.split('/')[1])
    if (!prefix) continue
    subnet.addSubnet(item.address, prefix, family)
    if (subnet.check(address, family)) return item.address
  }
}

async function listen(route, stream, signal, admit) {
  const servers = []
  try {
    const offers = await Promise.allSettled(addresses(route).map(async ({ address }) => {
      signal.throwIfAborted()
      const listener = createServer(raw => admit(raw))
      listener.maxConnections = 3
      servers.push(listener)
      listener.on('error', () => listener.close())
      listener.listen({ host: address, port: 0, exclusive: true, signal })
      await once(listener, 'listening', { signal })
      return { address, port: listener.address().port }
    }))
    const endpoints = offers.filter(r => r.status === 'fulfilled').map(r => r.value)
    if (!endpoints.length) throw Error('no_address')
    write(stream, JSON.stringify(endpoints))
    await once(stream, 'close', { signal })
  } finally {
    for (const listener of servers) listener.close()
  }
}

export async function dialTargets(route, endpoints, signal, interfaces = networkInterfaces(), lookup) {
  if (!Array.isArray(endpoints) || endpoints.length > 4) throw Error('negotiation')
  const local = addresses(route, interfaces)
  const targets = await Promise.all(endpoints.map(async endpoint => {
    const { address, port } = endpoint || {}
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    let localAddress = localSource(route, address, local)
    if (!localAddress && route === 'lan') localAddress = await vpnSource(address, interfaces, signal, lookup)
    if (localAddress) return { host: address, port, localAddress }
  }))
  signal.throwIfAborted()
  return targets.filter(Boolean)
}

async function connectAddress(route, stream, signal) {
  const targets = await dialTargets(route, JSON.parse(await readOffer(stream)), signal)
  if (!targets.length) throw Error('no_address')
  const sockets = new Set()
  let winner
  try {
    const attempts = []
    for (const target of targets) {
      const socket = connect({ ...target, signal })
      socket.on('error', () => {})
      sockets.add(socket)
      attempts.push(once(socket, 'connect', { signal }).then(() => socket))
    }
    try { winner = await Promise.any(attempts) }
    catch (error) { throw error.errors[0] }
    return winner
  } finally {
    for (const socket of sockets) if (socket !== winner) socket.destroy()
  }
}

export function serveProbes({ tls, lease, accept, signal, log }) {
  const seen = new Set()
  const timer = setTimeout(() => tls.destroy(), 15000)
  timer.unref()
  tls.once('close', () => clearTimeout(timer))
  acceptMux(tls, stream => {
    const stop = new AbortController()
    const pending = new Set()
    const lifetime = AbortSignal.any([signal, stop.signal])
    const leaseId = lease.info.lease_id
    const admit = raw => {
      if (lifetime.aborted || stream.destroyed || lease.probe !== tls) return raw.destroy()
      pending.add(raw)
      raw.once('close', () => pending.delete(raw))
      void accept(raw, leaseId, route, tls)
    }
    let route
    stream.once('close', () => {
      // Admission detaches exactly one raw stream from the disposable probe.
      if (!pending.has(lease.admittedRaw)) stop.abort()
      for (const raw of pending) if (raw !== lease.admittedRaw) raw.destroy()
    })
    async function offer() {
      route = await read(stream)
      if (!peerPaths.includes(route) || seen.has(route) || lease.probe !== tls) throw Error('unsupported')
      seen.add(route)
      if (route === 'lan' || route === 'ipv6') return listen(route, stream, lifetime, admit)
      const raw = await nativePath(route, 'host', offer => {
        write(stream, offer)
        return read(stream)
      }, lifetime)
      admit(raw)
    }
    offer().catch(error => {
      if (lifetime.aborted || stream.destroyed) return
      const reason = failureReason(error)
      log('route.failed', { leaseId, route, reason })
      // Keep arbitrary native errors and addresses out of the response.
      if (['helper_missing', 'no_address', 'unsupported'].includes(reason)) {
        write(stream, 'error:' + reason)
        stream.end()
      } else stream.destroy()
    })
  })
}

export function createProbes(dial) {
  const mux = createMuxClient(dial)
  return {
    close: mux.close,
    async connect(route, signal) {
      const stream = await mux.open(signal)
      write(stream, route)
      if (route === 'lan' || route === 'ipv6') return connectAddress(route, stream, signal)
      return nativePath(route, 'viewer', answer => answer === undefined ? readOffer(stream) : write(stream, answer), signal)
    },
  }
}
