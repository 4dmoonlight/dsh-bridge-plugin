import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { chooseLivePath, pathInfo, rankPaths, sampleLatency } from './route-policy.js'
import { readBytes } from './lan-offer.js'

export const PREVIEW_TIMEOUT_MS = 8000

// A measurement authenticates the pair but never opens HTTP/2 streams. The
// winning path must still send the original proof and receive an admission ACK.
export function latencyBinding(proof) {
  return createHash('sha256').update('dsh-rtt/1').update(proof).digest()
}

export async function serveLatency(socket, preview = false, count = 2) {
  socket.write(Buffer.from([1]))
  for (let i = 0; i < (count === 3 ? 3 : 2); i++) socket.write(await readBytes(socket, 1))
  // A preview ends with the last echo. Never read a browser admission proof.
  if (preview) return
  return readBytes(socket, 32, 8000)
}

export async function measureLatency(socket, leaseId, proof, count = 2) {
  socket.write(Buffer.concat([Buffer.from(leaseId, 'ascii'), latencyBinding(proof)]))
  if ((await readBytes(socket, 1))[0] !== 1) throw Error('pair_handshake_failed')
  return sampleLatency(count, async i => {
    const start = performance.now()
    socket.write(Buffer.from([i]))
    if ((await readBytes(socket, 1))[0] !== i) throw Error('pair_handshake_failed')
    return performance.now() - start
  })
}

// Compare only round trips on established paths. Helper startup and
// rendezvous can take seconds even for a very fast eventual data path.
export async function fastestCarrier({ routes, current, signal, prepare, measure, onMeasure, onFailure, preview = false,
  // Leave time for the winner's proof before the host's 8 s admission timeout.
  timeout = preview ? PREVIEW_TIMEOUT_MS : PREVIEW_TIMEOUT_MS - 500 }) {
  const controllers = new Set()
  const candidates = []
  let winner
  const deadline = setTimeout(() => {
    for (const controller of controllers) {
      if (candidates.some(c => c.controller === controller) || controller.signal.aborted) continue
      controller.abort(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }))
    }
  }, timeout)
  try {
    const checks = routes.map(route => ({ route, active: route === current?.route }))
    // A TURN-backed data channel can recover direct connectivity after a
    // network change. Test a fresh ICE pair alongside the existing heartbeat.
    const retryIce = current?.route === 'webrtc' && current.pathInfo?.path_kind !== 'direct'
    if (retryIce) checks.push({ route: 'webrtc', active: false })
    await Promise.all(checks.map(async ({ route, active }) => {
      const controller = new AbortController()
      controllers.add(controller)
      const path = AbortSignal.any([signal, controller.signal])
      let socket, listener
      try {
        path.throwIfAborted()
        const cancelled = new Promise((_, reject) => {
          listener = addAbortListener(path, () => reject(path.reason))
        })
        if (!active) socket = await Promise.race([prepare(route, path), cancelled])
        path.throwIfAborted()
        const value = await Promise.race([active ? current.measure() : measure(socket), cancelled])
        path.throwIfAborted()
        const { rtt, ...samples } = typeof value === 'number' ? { rtt: value } : value || {}
        if (!Number.isFinite(rtt) || rtt < 0) throw Error('timeout')
        const info = pathInfo(route, active ? current.pathInfo : socket.pathInfo)
        const details = { ...info, ...samples }
        if (preview || !retryIce || route !== 'webrtc') onMeasure?.(route, rtt, details)
        if (!preview) candidates.push({ route, socket, rtt, ...info, rtt_spread_ms: samples.rtt_spread_ms,
          active, controller, details })
      } catch (error) {
        controller.abort()
        if (!signal.aborted) onFailure(route, error)
      } finally {
        listener?.[Symbol.dispose]()
        // Publish and dispose each sample independently. A slow rendezvous
        // must not hold open a faster path until its proof timeout.
        if (preview) controller.abort()
        if (controller.signal.aborted) socket?.destroy()
      }
    }))
    signal.throwIfAborted()
    if (preview) return
    const ranked = rankPaths(candidates.filter(c => !c.socket?.destroyed))
    if (retryIce) {
      const ice = ranked.find(c => c.route === 'webrtc')
      if (ice) onMeasure?.(ice.route, ice.rtt, ice.details)
    }
    winner = current ? chooseLivePath(ranked, current) : ranked[0]
    if (winner) return { socket: winner.socket, route: winner.route, rtt: winner.rtt }
  } finally {
    clearTimeout(deadline)
    for (const controller of controllers) if (winner?.controller !== controller) controller.abort()
  }
}
