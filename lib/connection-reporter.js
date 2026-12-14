import { randomBytes } from 'node:crypto'

// Only events emitted by the connection code may leave the device. In
// particular, never tail a local log file that may belong to an older login.
export const diagnosticEvents = new Set([
  'host.ready', 'host.retry', 'frp.host_retry', 'frp.listener_failed', 'paths.failed', 'paths.ready',
  'route.start', 'route.measured', 'route.selected', 'route.closed', 'route.failed', 'route.fallback', 'route.skipped',
  'carrier.accept', 'carrier.rejected', 'view.lease_received', 'view.opened', 'view.failed',
  'view.renewed', 'view.renew_failed', 'presence.failed', 'presence.recovered',
  'device.enrolled', 'device.revoked', 'pair.enrolled', 'state.snapshot', 'state.resync', 'state.catchup',
])
const MAX_PENDING = 256
const BATCH_SIZE = 16

// Each reporter is bound to one authenticated device and one Hub for life.
export function createConnectionReporter(send, version) {
  let enabled, timer, sending = false, closed = false
  let retryMs = 0
  const pending = []
  function schedule() {
    if (closed || !enabled || timer || sending || !pending.length) return
    timer = setTimeout(flush, retryMs || 2000)
    timer.unref?.()
  }
  async function flush() {
    clearTimeout(timer)
    timer = null
    if (closed || !enabled || sending || !pending.length) return
    sending = true
    const batch = pending.splice(0, BATCH_SIZE)
    try {
      const ack = await send({ events: batch, version })
      if (ack?.ok !== true) throw Error('diagnostics_unconfirmed')
      retryMs = 0
    } catch (error) {
      // Keep IDs stable even if the server committed before the response was lost.
      // A rejected payload must not block all subsequent batches.
      if (!closed && enabled && ![400, 401, 403, 404, 413].includes(error?.status)) {
        pending.unshift(...batch)
        if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
        retryMs = Math.min(60_000, retryMs ? retryMs * 2 : 4000)
      }
    } finally {
      sending = false
      schedule()
    }
  }
  return {
    add(row) {
      if (closed || enabled === false || !diagnosticEvents.has(row.event)) return
      if (pending.length >= MAX_PENDING) pending.shift()
      pending.push({ ...row, id: randomBytes(12).toString('hex') })
      schedule()
    },
    enable(supported) {
      enabled = supported
      if (!enabled) pending.length = 0
      schedule()
    },
    flush,
    close() {
      closed = true
      clearTimeout(timer)
      pending.length = 0
    },
  }
}
