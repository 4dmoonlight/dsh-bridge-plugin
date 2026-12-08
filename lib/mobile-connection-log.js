import { channel } from 'node:diagnostics_channel'

const operations = new Map([
  ['GET /api/relay/status', 'mobile.status'],
  ['GET /api/relay/pairing', 'mobile.qr'],
  ['GET /api/relay/tailcat/pairing', 'mobile.tailcat_qr'],
  ['POST /api/mobile/v1/pair', 'mobile.pair'],
  ['POST /api/relay/internal/pairing', 'mobile.lookup_ticket'],
  ['POST /api/relay/internal/issue-credential', 'mobile.issue_credential'],
  ['POST /api/relay/internal/rotate-pairing', 'mobile.rotate_ticket'],
  ['POST /api/relay/toggle', 'mobile.toggle'],
  ['POST /api/relay/config', 'mobile.configure'],
  ['POST /api/relay/frp/import', 'mobile.frp_import'],
  ['POST /api/relay/frp/stop', 'mobile.frp_stop'],
  ['POST /api/relay/tailcat/enabled', 'mobile.tailcat_toggle'],
  ['POST /api/relay/reconnect', 'mobile.reconnect'],
])

// Observe the local DSH listener regardless of which plugin owns its mobile routes.
// Use the HTTP outcome only. QR, FRP config and credential bodies are sensitive.
export function observeMobileConnections(webServer, log) {
  const requests = channel('http.server.request.start')
  let active = true
  function observe({ request, response }) {
    if (request.socket.localPort !== webServer.port || request.socket.localAddress !== webServer.host) return
    const event = operations.get(request.method + ' ' + request.url.split('?', 1)[0])
    if (!event) return
    const start = performance.now()
    response.once('close', () => {
      if (!active) return
      // Both mobile panels poll status. Only failed or interrupted polls are useful here.
      if (event === 'mobile.status' && response.writableFinished && response.statusCode < 400) return
      const elapsed = performance.now() - start
      if (response.writableFinished) log(event, { status: response.statusCode, elapsed })
      else log(event, { reason: 'closed', elapsed })
    })
  }
  requests.subscribe(observe)
  return () => { active = false; requests.unsubscribe(observe) }
}
