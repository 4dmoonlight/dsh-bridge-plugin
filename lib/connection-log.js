import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function connectionId(leaseId) {
  return createHash('sha256').update('bridge-log/1:' + leaseId).digest('hex').slice(0, 24)
}

const vpnReasons = new Set(['vpn_route_policy', 'vpn_interface_unavailable', 'vpn_profile_setup', 'vpn_unavailable'])
const routes = new Set(['vpn', 'lan', 'ipv6', 'tailcat', 'xtcp', 'webrtc', 'iroh', 'frp', 'hub'])
const reasons = new Set(['timeout', 'refused', 'dns', 'unreachable', 'authentication', 'unavailable', 'cooldown',
  'frp_slow', 'closed', 'helper_missing', 'no_address', 'negotiation', 'unsupported', ...vpnReasons])
export function failureReason(error) {
  if (reasons.has(error?.message)) return error.message
  if (error?.status === 401 || error?.status === 403) return 'authentication'
  if (['relay_bad_certificate', 'device_not_paired', 'invalid_endpoint_proof', 'pair_handshake_failed'].includes(error?.message)) return 'authentication'
  if (error?.code === 'ETIMEDOUT' || ['frp_timeout', 'relay_timeout', 'relay_tls_timeout'].includes(error?.message)) return 'timeout'
  if (error?.code === 'ECONNREFUSED') return 'refused'
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code)) return 'dns'
  if (['ENETUNREACH', 'EHOSTUNREACH'].includes(error?.code)) return 'unreachable'
  if (['ECONNRESET', 'EPIPE'].includes(error?.code)) return 'closed'
  return 'unavailable'
}

// This sink accepts only protocol metadata. In particular, never serialize caller errors or frames.
export function connectionLog(directory, maxBytes = 1024 * 1024, report) {
  const file = join(directory, 'connections.jsonl')
  return (event, { leaseId, route, reason, elapsed, rtt, failures, feed, seq, changed, status, retryMs } = {}) => {
    const http = Number.isInteger(status) && status >= 100 && status <= 599
    const row = { ts: new Date().toISOString(), level: reasons.has(reason) || (http && status >= 400) ? 'warn' : 'info', component: 'plugin', event }
    if (http) row.http_status = status
    if (Number.isSafeInteger(retryMs) && retryMs >= 0) row.retry_ms = retryMs
    if (feed === 'presence' || feed === 'sidebar') row.feed = feed
    if (Number.isSafeInteger(seq) && seq >= 0) row.cursor_seq = seq
    if (Number.isSafeInteger(changed) && changed >= 0) row.changed_rows = changed
    if (leaseId) row.connection_id = connectionId(leaseId)
    if (routes.has(route)) row.route = route
    if (reasons.has(reason)) row.reason = reason
    if (Number.isFinite(elapsed)) row.elapsed_ms = Math.max(0, Math.round(elapsed))
    if (Number.isFinite(rtt) && rtt >= 0 && rtt <= 60000) row.rtt_ms = Math.round(rtt)
    if (Number.isSafeInteger(failures) && failures >= 0) row.consecutive_failures = failures
    try { report?.(row) } catch { /* The local log is independent of reporting. */ }
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const line = JSON.stringify(row) + '\n'
      if ((statSync(file, { throwIfNoEntry: false })?.size || 0) + Buffer.byteLength(line) > maxBytes) {
        renameSync(file, file + '.1')
      }
      appendFileSync(file, line, { mode: 0o600 })
    } catch { /* Diagnostics must not break a device connection. */ }
  }
}
