import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { readBytes } from './lan-offer.js'

// A measurement authenticates the pair but never opens HTTP/2 streams. The
// winning path must still send the original proof and receive an admission ACK.
export function latencyBinding(proof) {
  return createHash('sha256').update('dsh-rtt/1').update(proof).digest()
}

export async function serveLatency(socket) {
  socket.write(Buffer.from([1]))
  for (let i = 0; i < 2; i++) socket.write(await readBytes(socket, 1))
  return readBytes(socket, 32, 8000)
}

export async function measureLatency(socket, leaseId, proof) {
  socket.write(Buffer.concat([Buffer.from(leaseId, 'ascii'), latencyBinding(proof)]))
  if ((await readBytes(socket, 1))[0] !== 1) throw Error('pair_handshake_failed')
  const start = performance.now()
  for (let i = 0; i < 2; i++) {
    socket.write(Buffer.from([i]))
    if ((await readBytes(socket, 1))[0] !== i) throw Error('pair_handshake_failed')
  }
  return (performance.now() - start) / 2
}

// Compare only round trips on established paths. Helper startup and
// rendezvous can take seconds even for a very fast eventual data path.
export async function fastestCarrier({ routes, current, signal, prepare, measure, onMeasure, onFailure, timeout = 4500 }) {
  const controllers = new Map()
  const candidates = []
  let winner
  const deadline = setTimeout(() => {
    for (const [route, controller] of controllers) {
      if (candidates.some(c => c.route === route) || controller.signal.aborted) continue
      controller.abort(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }))
    }
  }, timeout)
  try {
    await Promise.all(routes.map(async route => {
      const controller = new AbortController()
      controllers.set(route, controller)
      const path = AbortSignal.any([signal, controller.signal])
      let socket, listener
      try {
        path.throwIfAborted()
        const cancelled = new Promise((_, reject) => {
          listener = addAbortListener(path, () => reject(path.reason))
        })
        const active = current?.route === route
        if (!active) socket = await Promise.race([prepare(route, path), cancelled])
        path.throwIfAborted()
        const rtt = await Promise.race([active ? current.measure() : measure(socket), cancelled])
        path.throwIfAborted()
        if (!Number.isFinite(rtt) || rtt < 0) throw Error('timeout')
        candidates.push({ route, socket, rtt })
        onMeasure(route, rtt)
      } catch (error) {
        controller.abort()
        socket?.destroy()
        if (!signal.aborted) onFailure(route, error)
      } finally { listener?.[Symbol.dispose]() }
    }))
    signal.throwIfAborted()
    winner = candidates.filter(c => !c.socket?.destroyed).sort((a, b) =>
      a.rtt - b.rtt || Number(b.route === current?.route) - Number(a.route === current?.route))[0]
    return winner
  } finally {
    clearTimeout(deadline)
    for (const [route, controller] of controllers) if (winner?.route !== route) controller.abort()
  }
}
