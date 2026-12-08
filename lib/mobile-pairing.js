// Issue a Tailcat-only invitation using the companion's live ticket and transport.
// The companion's original multi-route QR stays available from its settings panel.
export function tailcatPairingHandler({ getState, transport, pairingPayload, pairingText, renderQr, sendJson }) {
  return async (_req, res) => {
    res.setHeader('cache-control', 'no-store')
    const error = (status, code) => sendJson(res, status, { ok: false, error: { code } })
    const state = getState()
    if (!state.enabled) return error(409, 'mobile_access_disabled')
    if (state.pairingPolicy === 'deny') return error(403, 'mobile_pairing_denied')
    if (state.tailcatEnabled === false || !transport) return error(503, 'mobile_tailcat_unavailable')

    // Project only the pairing identity. Automatic LAN candidates and saved
    // provider routes would otherwise take precedence on the phone.
    const { name, instanceId, pairingCode, pairingTicket } = state
    const { payload } = pairingPayload({ name, instanceId, pairingCode, pairingTicket }, 0)
    const invitation = await transport.openPairingWindow(120).catch(() => null)
    if (!invitation) return error(503, 'mobile_tailcat_unavailable')
    payload.tailcat = { version: 1, ...invitation }
    const svg = await renderQr(pairingText(payload), { type: 'svg', margin: 4, width: 1024, errorCorrectionLevel: 'M' })
    const current = getState()
    if (!current.enabled || current.pairingPolicy === 'deny' || current.tailcatEnabled === false ||
        current.instanceId !== instanceId || current.pairingCode !== pairingCode || current.pairingTicket !== pairingTicket) {
      return error(409, 'mobile_pairing_changed')
    }
    return sendJson(res, 200, { ok: true, svg })
  }
}
