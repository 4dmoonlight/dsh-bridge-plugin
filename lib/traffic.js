// Meter the browser-facing HTTP/WebSocket payload once, on the viewing Mac.
// Signaling, TLS records, HTTP/2 framing and keepalives never reach this layer.
export const MAX_TRAFFIC_BYTES = 2 ** 40

export function createViewTraffic(leaseId, log) {
  const pending = new Map()
  let upload = 0, download = 0, closed = false

  function track(route, browser, remote) {
    if (closed) return
    let bucket = pending.get(route)
    if (!bucket) {
      bucket = { up: 0, down: 0 }
      pending.set(route, bucket)
    }
    // These handlers share the existing pipes. Keep only numeric lengths.
    // A stream that drains after a switch continues using its original bucket.
    browser.on('data', bytes => {
      if (closed) return
      bucket.up += bytes.byteLength
      upload += bytes.byteLength
    })
    remote.on('data', bytes => {
      if (closed) return
      bucket.down += bytes.byteLength
      download += bytes.byteLength
    })
  }

  function flush() {
    for (const [route, bucket] of pending) {
      while (bucket.up || bucket.down) {
        const uploadBytes = Math.min(MAX_TRAFFIC_BYTES, bucket.up)
        const downloadBytes = Math.min(MAX_TRAFFIC_BYTES, bucket.down)
        bucket.up -= uploadBytes
        bucket.down -= downloadBytes
        log('route.traffic', { leaseId, route, uploadBytes, downloadBytes })
      }
    }
  }

  const timer = setInterval(flush, 60_000)
  timer.unref?.()
  return {
    track,
    snapshot: () => ({ upload_bytes: upload, download_bytes: download }),
    close() {
      if (closed) return
      closed = true
      clearInterval(timer)
      flush()
      pending.clear()
    },
  }
}
