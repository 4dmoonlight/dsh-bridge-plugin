// Lease-scoped multiplexing. HTTP/2 supplies ordered streams, independent
// flow-control windows, cancellation and an aggregate connection window.
import { connect, constants, performServerHandshake } from 'node:http2'
import { Duplex } from 'node:stream'
import { sampleLatency } from './route-policy.js'

export const BINARY_CHUNK = 64 * 1024
const WINDOW = 256 * 1024
export const MAX_BUFFER = 2 * 1024 * 1024
export const MAX_STREAMS = 8
const settings = { initialWindowSize: WINDOW, maxConcurrentStreams: MAX_STREAMS, enablePush: false }
const options = { settings, maxSessionMemory: 8, maxHeaderListPairs: 8 }

export function binaryCarrier(send, close) {
  const raw = new Duplex({
    read() {},
    write(bytes, _encoding, done) {
      try {
        for (let i = 0; i < bytes.length; i += BINARY_CHUNK) send(bytes.subarray(i, i + BINARY_CHUNK))
        done()
      } catch (error) { done(error) }
    },
    destroy(error, done) { close(); done(error) },
  })
  raw.on('error', () => {})
  return raw
}

export function receiveBinary(raw, bytes) {
  if (!bytes.length || bytes.length > BINARY_CHUNK || raw.readableLength + bytes.length > MAX_BUFFER) {
    raw.destroy(new Error('relay_binary_limit'))
    return
  }
  raw.push(bytes)
}

function track(session, socket) {
  session.on('error', () => {})
  session.once('close', () => socket.destroy())
  socket.once('close', () => session.destroy())
  const setWindow = () => { if (!session.destroyed) session.setLocalWindowSize(MAX_BUFFER / 2) }
  if (session.connecting) session.once('connect', setWindow)
  else setWindow()
  return session
}

export function acceptMux(socket, admit) {
  // The manually admitted server TLSSocket emits 'secure', while the HTTP/2
  // socket adapter waits for client-style 'secureConnect'. Pass its secured bytes.
  const admitted = Duplex.from({ readable: socket, writable: socket })
  const session = track(performServerHandshake(admitted, options), socket)
  session.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    // A peer can cancel a losing probe before Node delivers its queued
    // stream event. Responding to that stream can throw synchronously.
    if (stream.destroyed || stream.closed || session.destroyed) return
    try {
      if (headers[':method'] !== 'CONNECT' || headers[':authority'] !== 'dsh' || Object.keys(headers).length !== 2) {
        stream.close(constants.NGHTTP2_REFUSED_STREAM)
        return
      }
      stream.respond({ ':status': 200 })
    } catch { stream.destroy(); return }
    admit(stream)
  })
}

// HTTP/2 PING measures a full round trip over the pinned, multiplexed path.
// Share a pending heartbeat with a route check. A new check can explicitly
// ask for a fresh PING instead of using an older completed sample.
function monitor(session, onUnstable) {
  let heartbeat, pending, latency, baseline, slow = 0, last = -Infinity
  function schedule() {
    if (!onUnstable) return
    heartbeat = setTimeout(measure, 65_000)
    heartbeat.unref?.()
  }
  function measure({ fresh = false, samples } = {}) {
    const count = samples === 2 || samples === 3 ? samples : undefined
    if (pending) {
      // A route check can reuse an in-flight heartbeat as its first PING.
      pending.count ??= count
      return count ? pending.promise : pending.rtt
    }
    if (!count && !fresh && performance.now() - last <= 60_000) return Promise.resolve(latency)
    last = performance.now()
    clearTimeout(heartbeat)
    const sample = pending = Promise.withResolvers()
    sample.count = count
    sample.rtt = sample.promise.then(result => result?.rtt)
    function ping(done) {
      if (pending !== sample) return done()
      const cancel = sample.cancel = () => ack(true)
      const timeout = setTimeout(cancel, 3000)
      timeout.unref?.()
      function ack(error, ms) {
        if (sample.cancel !== cancel) return
        sample.cancel = undefined
        clearTimeout(timeout)
        done(error ? undefined : ms)
      }
      try { session.ping(ack) } catch { cancel() }
    }
    function finish(result) {
      if (pending !== sample) return
      pending = undefined
      const ms = latency = result?.rtt
      const error = !result
      sample.resolve(result)
      schedule()
      // Ignore a single spike. A missed acknowledgement or two consecutive
      // large deviations from this path's usual RTT warrant an early check.
      if (!error && baseline !== undefined && ms > Math.max(150, baseline * 3)) slow++
      else {
        slow = 0
        if (!error) baseline = baseline === undefined ? ms : baseline * 0.8 + ms * 0.2
      }
      if (error || slow >= 2) {
        slow = 0
        if (!error) baseline = ms
        onUnstable?.()
      }
    }
    ping(ms => {
      if (ms === undefined) return finish()
      if (!sample.count) return finish({ rtt: ms })
      // Update the baseline and spike counter only once for a whole batch.
      sampleLatency(sample.count, i => i ? new Promise(ping) : ms).then(finish, () => finish())
    })
    return count ? sample.promise : sample.rtt
  }
  schedule()
  return {
    measure, latency: () => latency,
    stop() {
      clearTimeout(heartbeat)
      const sample = pending
      pending = undefined
      sample?.cancel?.()
      sample?.resolve()
    },
  }
}

// The caller provides a fresh authenticated carrier on reconnect. A request
// already assigned to a failed session is never replayed.
export function createMuxClient(dial, { onConnected, onUnstable } = {}) {
  const lifetime = new AbortController()
  const sessions = new Set()
  let session, opening, health
  function connected() {
    return Boolean(session && !session.closed && !session.destroyed && !lifetime.signal.aborted)
  }
  function attach(socket) {
    lifetime.signal.throwIfAborted()
    if (socket.destroyed) throw Error('relay_closed')
    const next = track(connect('https://dsh', { ...options, createConnection: () => socket }), socket)
    sessions.add(next)
    function disconnected() {
      if (session !== next) return
      health.stop()
      session = health = undefined
      if (!lifetime.signal.aborted) onUnstable?.()
    }
    next.once('goaway', disconnected)
    next.once('close', () => { sessions.delete(next); disconnected() })
    const previous = session
    health?.stop()
    session = next
    health = monitor(next, onUnstable)
    // Graceful GOAWAY drains the previous streams. New requests use next.
    previous?.close()
    onConnected?.()
  }
  function replace(socket) {
    if (connected() && !opening) {
      try { attach(socket); return true } catch {}
    }
    socket.destroy()
    return false
  }
  async function ready() {
    lifetime.signal.throwIfAborted()
    if (!connected()) {
      opening ??= (async () => {
        const socket = await dial(lifetime.signal)
        try { attach(socket) } catch (error) { socket.destroy(); throw error }
      })().finally(() => { opening = undefined })
      await opening
    }
  }
  async function open(signal, onStream) {
    signal.throwIfAborted()
    await ready()
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    // Register cancellation before the stream can emit anything: a signal
    // aborted while `request()` was still starting must still reset this
    // stream only, never the shared session (Node 22 drops late listeners).
    let stream
    let aborted = false
    // Closing the stream locally is not enough: Node 22 never sends RST_STREAM
    // for a plain destroy(), so the peer keeps the request open. Cancel first.
    const cancel = () => {
      if (!stream) return
      try { stream.close(constants.NGHTTP2_CANCEL) } catch {}
      stream.destroy()
    }
    const abort = () => {
      aborted = true
      cancel()
    }
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    signal.addEventListener('abort', abort, { once: true })
    try {
      stream = session.request({ ':method': 'CONNECT', ':authority': 'dsh' }, { endStream: false })
    } catch (error) {
      signal.removeEventListener('abort', abort)
      throw error
    }
    if (aborted) cancel()
    stream.once('close', () => signal.removeEventListener('abort', abort))
    stream.on('error', () => {})
    // CONNECT and the first request bytes can travel together. Both peers
    // already authenticated the carrier, and the target is a fixed local parser.
    stream.once('response', headers => { if (headers[':status'] !== 200) stream.destroy() })
    // Capture the selected carrier before yielding. A replacement may take
    // over new requests while this stream keeps draining on its original path.
    onStream?.(stream)
    return stream
  }
  return {
    ready, open, replace, connected,
    latency: () => connected() ? health.latency() : undefined,
    measure: options => connected() ? health.measure(options) : Promise.resolve(),
    close() {
      lifetime.abort()
      health?.stop()
      for (const active of sessions) active.destroy()
    },
  }
}
