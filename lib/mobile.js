import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { tailcatPairingHandler } from './mobile-pairing.js'

// Cordis loads this entry in its own scope. The Google pairing service can
// start even if a mobile dependency or a phone transport fails to initialize.
export const name = 'dsh-cross-device-mobile'
export const inject = ['webServer', 'connection']

function mobileServer(server, connection) {
  // Upstream's additional computer-to-computer pairing is served over both
  // HTTP and upgraded sockets. Bridge uses its Google device identity there.
  function computerRoute(path) {
    return /^\/api\/(?:relay|mobile\/v1)\/remote-computers(?:\/|$)/.test(path)
  }
  return {
    get host() { return server.host },
    get port() { return server.port },
    registerUpgrade: server.registerUpgrade && (route => computerRoute(route.path)
      ? () => {} : server.registerUpgrade(route)),
    register(route) {
      if (computerRoute(route.path)) return () => {}
      // The pinned library has no self-updater. Its panel and phone can also
      // poll the registry directly. Leave those check routes unmounted.
      if (['/api/relay/update/check', '/api/mobile/v1/plugin/update/check'].includes(route.path)) return () => {}
      // The mobile protocol authenticates phones, and internal callbacks
      // authenticate the sidecar. All panel handlers require the DSH owner.
      if (route.auth === 'anonymous') return server.register(route)
      return server.register({ ...route, handler(req, res) {
        const { peer, rejection } = connection.admit(req)
        if (rejection || peer?.principal?.kind !== 'owner') {
          return res.writeHead(rejection === 401 ? 401 : 403, { 'cache-control': 'no-store' }).end()
        }
        return route.handler(req, res)
      } })
    },
  }
}

export async function apply(ctx) {
  const directory = ctx.get('profileContext')?.dir
  if (directory) {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    if (manifest.dsh?.profile?.bundles?.includes('dsh-mobile-plugin')) {
      ctx.logger.warn('AI-HUB is still mounted as a standalone plugin in this profile. Run the Bridge installer with --replace-mobile.')
      return
    }
  }
  // Resolve relative to the pinned distribution so its panel, sidecar,
  // native helpers and credential store all use the same implementation.
  // Never import its package entry, which starts npm and OTA self-updates.
  const root = import.meta.resolve('ai-hub-mobile-runtime/package.json')
  const { installTransportHosts } = await import(new URL('lib/shell/transport-host.js', root))
  const mobile = await import(new URL('lib/impl.js', root))
  const scope = ctx.isolate('webServer')
  scope.reflect.provide('webServer', mobileServer(ctx.webServer, ctx.connection))
  installTransportHosts(scope)
  const require = createRequire(root)
  const { localOnly } = require('./lib/http/routing.js')
  const { sendJson } = require('./lib/shared/http-util.js')
  const { pairingPayload, pairingText } = require('./lib/relay/pairing-payload.cjs')
  const renderQr = require('qrcode').toString
  const host = scope.get('dshMobileTransportTailcat', false)
  const runtimeScope = scope.isolate('dshMobileTransportTailcat')
  let pairing
  runtimeScope.reflect.provide('dshMobileTransportTailcat', {
    ensure(options) {
      const transport = host.ensure(options)
      pairing = tailcatPairingHandler({
        getState: options.providers.getState, transport, pairingPayload, pairingText, renderQr, sendJson,
      })
      return transport
    },
  })
  // The companion resolves its transport host while mounting. Start it once the
  // parent has finished providing that service so it uses the same live session.
  runtimeScope.plugin({
    name: 'dsh-cross-device-phone-runtime', inject: ['webServer', 'dshMobileTransportTailcat'],
    apply(child) {
      mobile.apply(child)
      child.effect(() => child.webServer.register({
        kind: 'exact', path: '/api/relay/tailcat/pairing', handler: localOnly('GET', pairing),
      }))
    },
  })
}
