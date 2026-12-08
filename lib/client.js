/**
 * 客户端半：侧边栏图标打开 main 插槽里的「跨设备」登录与远程控制页。
 * 本文件不经构建；使用宿主提供的 React，不使用 JSX。
 */

window.__ModuleLoader__.load({
  id: 'dsh-cross-device',
  factory(require) {
    const { createElement: h, useState, useEffect, useRef, useCallback } = require('react')

    const API = '/api/cross-device'
    const GOOGLE_START_PATH = '/web/google/start'
    const MOBILE_ROUTES = ['/api/relay/pairing', '/api/relay/status', '/api/relay/toggle', '/api/relay/addresses', '/api/relay/config']
    const GOOGLE_ORIGIN = 'https://accounts.google.com'
    const GOOGLE_AUTH_PATH = '/o/oauth2/v2/auth'
    const STATUS_PATH = '/web/status'
    const VIEW_CONTEXT = '/plugins/dsh-cross-device/view-context.json'
    const TARGET_CHECK = '/plugins/dsh-cross-device/update/check'
    const TARGET_INSTALL = '/plugins/dsh-cross-device/update/install'
    const viewHost = new URL(window.location.origin).hostname
    const remoteView = /^[a-f0-9]{32}\./.test(viewHost)
    const pairedView = /^[a-f0-9]{32}\.dsh-relay\.localhost$/.test(viewHost)
    const VIEW_ROUTES = { vpn: 'VPN（局域网直连）', frp: 'FRP 中转', hub: 'Hub 中继', portal: 'Hub 中继（浏览器门户）' }
    const INITIAL = { value: null, loading: true, error: '' }

    const S = {
      wrap: { height: '100%', boxSizing: 'border-box', overflow: 'auto', padding: '10px 12px', fontSize: 13 },
      page: { maxWidth: 640, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 10 },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
      heading: { margin: 0, fontSize: 13, fontWeight: 600 },
      btn: { border: '1px solid var(--dsh-border, #d0d0d0)', borderRadius: 6, background: 'transparent', color: 'inherit', padding: '4px 8px', fontSize: 12 },
      primary: { background: '#1d4ed8', color: '#fff', borderColor: 'transparent', padding: '6px 12px', fontSize: 13, fontWeight: 600 },
      section: { display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--dsh-border, #d0d0d0)', paddingTop: 8 },
      list: { listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 },
      device: { border: '1px solid var(--dsh-border, #d0d0d0)', borderRadius: 6, padding: '6px 8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6 },
      dot: (online) => ({ width: 7, height: 7, borderRadius: '50%', background: online ? '#22c55e' : '#9ca3af', flex: '0 0 auto' }),
      name: { fontWeight: 600, overflowWrap: 'anywhere' },
      meta: { margin: 0, fontSize: 12, opacity: 0.8, overflowWrap: 'anywhere' },
      error: { margin: 0, fontSize: 12, color: 'var(--dsh-text-danger, #dc2626)' },
      tag: { fontSize: 11, padding: '0 4px', borderRadius: 4, border: '1px solid currentColor', opacity: 0.8 },
      form: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 },
      field: { display: 'grid', gap: 2, width: '100%', maxWidth: 380, fontSize: 12 },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '5px 8px', fontSize: 13,
        borderRadius: 6, border: '1px solid var(--dsh-border, #d0d0d0)', background: 'transparent', color: 'inherit',
      },
    }

    const ERRORS = {
      invalid_vpn_profile: '请检查配置名称。',
      invalid_vpn_targets: '每台目标 Mac 都需要有效的设备指纹和内网 IP 地址。',
      vpn_profile_conflict: '此配置已变更。请关闭编辑器，再次打开核对后保存。',
      vpn_profile_busy: '此配置正在保存，请稍后再试。',
      vpn_profile_missing: '本机找不到这份 VPN 配置。',
      vpn_interface_unavailable: '所选 VPN 接口不可用，请连接 VPN 并重新选择接口。',
      vpn_save_failed: '无法保存本机 VPN 配置。',
      vpn_read_failed: '无法读取本机 VPN 配置。',
      vpn_profile_permissions: 'VPN 配置目录的本机权限不正确。',
      update_busy: '已有升级正在进行。',
      update_changed: '可安装版本已变化，请重新检查更新。',
      update_invalid: '安装包校验失败，请重新检查更新。',
      update_manual: '请在运行该插件的 Mac 上手动安装。',
      update_install_failed: '安装未完成。请重试或在运行该插件的 Mac 上手动安装。',
      update_download_failed: '无法从 GitHub 下载安装包，请稍后重试。',
      mobile_plugin_missing: '手机配对服务未就绪，请检查手机插件是否已加载。',
      mobile_pairing_unavailable: '手机连接尚未就绪，请稍后重试。',
      mobile_pairing_denied: '当前设置禁止新手机配对，请在「管理线路和配对设备」中检查绑定权限。',
      mobile_routes_unavailable: '暂时无法生成配对码，请检查「管理线路和配对设备」中的线路后重试。',
      mobile_settings_failed: '手动直连地址未能应用，请重新打开高级设置检查。',
      settings_conflict: '另一台设备已更新连接设置，请按最新设置重试。',
      invalid_response: '本机 DSH 返回了无效的响应。',
      invalid_entry_url: '远端入口无效，已取消打开。',
      relay_not_ready: '中继尚未就绪，请稍后重试。',
      relay_unavailable: '无法连接远程控制中继，请检查连接后重试。',
      target_unavailable: '对方设备当前不可访问，请检查对方 DSH 是否在线。',
      device_not_found: '找不到此设备，请刷新设备列表。',
      relay_certificate_error: '无法验证中继的安全凭证，请检查配置后重试。',
      relay_requires_loopback: '本机 DSH 需要监听回环地址才能启用远程控制。',
      relay_not_supported: '本机 DSH 运行环境不支持远程控制，请升级后重试。',
      relay_view_limit: '已打开的远程窗口过多，请关闭不再使用的窗口后重试。',
      local_control_only: '请在本机直接打开 DSH 后修改连接设置。',
      unauthorized: '凭据无效或已过期，请检查本机 DSH 配置。',
      hub_error: '无法连接中继，请检查中继连接后重试。',
      hub_unavailable: '无法连接中继，请检查中继连接后重试。',
      invalid_hub_response: '中继返回了无效的响应。',
      web_busy: '本机正在处理另一项 Web 操作，请稍后重试。',
      web_hub_mismatch: '请使用现有 Web 身份所在的中继；各设备必须使用同一中继。',
      google_not_configured: '此中继不支持 Google 登录或尚未配置，请联系中继管理员。',
      invalid_return_origin: '当前 DSH Web 地址无法接收 Google 登录回调。请从中继允许的 DSH Web 地址打开此页后重试。',
      google_account_mismatch: '此 Web 身份已关联其他 Google 账号。请使用原账号登录。',
      google_flow_limit: '此中继的 Google 登录请求过多，请稍后重试。',
      invalid_google_authorization_url: '收到的 Google 登录链接无效，已取消打开。',
      popup_closed: '新标签页已关闭，请重新打开。',
      invalid_hub_url: '中继地址无效。',
      rate_limited: '操作过于频繁，请稍后重试。',
      web_not_joined: '请先使用 Google 登录。',
      google_binding_required: '请先使用 Google 登录。',
      not_paired: '无法访问此设备，请确认双方使用同一个 Google 账号登录。',
      pair_handshake_failed: '对端未通过设备认证。请检查设备身份和插件版本。',
      relay_bad_certificate: '对端证书与本机配对记录不一致或已过期。请在对方 Mac 核实身份。',
      invalid_endpoint_proof: '对端地址签名无效，请核对设备身份。',
      device_not_paired: '设备尚未登记或已解除配对。请确认双方的登录状态和插件版本。',
      paired_plugin_required: '请更新 Hub 和对方的跨设备插件，再进行配对。',
      peer_key_changed: '设备指纹已变更，请核实设备后撤销旧身份并重新登录。',
      frp_client_unavailable: 'FRP 客户端尚未就绪，仍可通过加密中继连接。',
      frp_listener_unavailable: 'FRP 回环端口不可用，已启用加密中继备用线路。',
      device_offline: '对方设备已离线。',
      web_not_enabled: '对方设备的远程连接尚未就绪。',
    }

    const routeName = route => ({ frp: 'FRP', hub: 'Hub', vpn: 'VPN' })[route] || '未知'
    const routeReasons = {
      vpn_unavailable: 'VPN 未连通',
      vpn_route_policy: '无法确认普通流量仍走本机原有网络，已跳过 VPN 直连',
      vpn_interface_unavailable: '所选 VPN 接口不可用',
      vpn_profile_setup: '需要重新选择系统 VPN 接口或填写目标内网 IP',
      timeout: '连接超时', refused: '端口拒绝连接', dns: '域名解析失败', unreachable: '网络不可达',
      authentication: '设备认证失败', unavailable: '线路不可用', cooldown: 'FRP 暂缓重试', frp_slow: 'Hub 先就绪',
    }

    function errorMessage(error) {
      if (Object.hasOwn(ERRORS, error?.message)) return ERRORS[error.message]
      if (error?.status === 403) return '本机 DSH 拒绝此操作（403），请检查本机配置和权限。'
      // Do not echo unrecognized server text that might include sensitive data.
      return Number.isInteger(error?.status)
        ? '操作失败（HTTP ' + error.status + '），请重试。'
        : '无法完成请求，请检查本机 DSH 和中继连接后重试。'
    }

    async function request(route, signal, payload) {
      const post = payload !== undefined
      const targetUpdate = route === TARGET_CHECK || route === TARGET_INSTALL
      const response = await fetch(targetUpdate || route === VIEW_CONTEXT || MOBILE_ROUTES.includes(route) ? route : API + route, {
        method: post ? 'POST' : 'GET',
        headers: post ? { 'x-cross-device': '1', 'content-type': 'application/json' } : { 'x-cross-device': '1' },
        body: post ? JSON.stringify(payload) : undefined,
        credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        // These routes require the real browser Origin even under a no-referrer document policy.
        ...(targetUpdate || [GOOGLE_START_PATH, '/web/revoke', '/web/settings', '/web/update/install', '/web/vpn', '/web/vpn/detail', '/web/vpn/save'].includes(route) ? { referrerPolicy: 'origin' } : null),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        const code = data?.error?.code
        throw Object.assign(new Error(typeof code === 'string' ? code : 'http_' + response.status), { status: response.status })
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_response')
      return data
    }

    function requireOk(data) {
      if (data.ok !== true) throw new Error('invalid_response')
    }

    function relayEntryUrl(value) {
      // Require an isolated localhost hostname, path and grant before URL normalization.
      if (typeof value !== 'string' || !/^http:\/\/[a-f0-9]{32}\.dsh-relay\.localhost:[1-9][0-9]{0,4}\/dsh-relay-enter#[A-Za-z0-9_-]{43}$/.test(value)) return null
      try {
        const url = new URL(value)
        return url.port && url.href === value ? url : null
      } catch {
        return null
      }
    }

    function hubAddress(value) {
      const address = value.trim()
      if (!/^https?:\/\/[^/]/i.test(address) || /[@?#\\\s\x00-\x1f\x7f]/.test(address)) return ''
      try {
        const url = new URL(address)
        if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return ''
        return url.hostname ? address : ''
      } catch {
        return ''
      }
    }

    function googleHubAddress(value) {
      const address = hubAddress(value)
      return /^https?:\/\/[^/]+\/?$/i.test(address) ? address : ''
    }

    function googleAuthorizationUrl(value) {
      // Require the literal endpoint before parsing (no alternate authorities,
      // URL normalization tricks or fragments). OAuth parameters are opaque here.
      if (typeof value !== 'string' || !value.startsWith(GOOGLE_ORIGIN + GOOGLE_AUTH_PATH + '?') || /[#\\\s\x00-\x1f\x7f]/.test(value)) return null
      try {
        const url = new URL(value)
        return url.origin === GOOGLE_ORIGIN && url.pathname === GOOGLE_AUTH_PATH &&
          !url.username && !url.password && !url.hash && url.search ? url : null
      } catch {
        return null
      }
    }

    function statusValue(data) {
      if (typeof data.joined !== 'boolean' || !Array.isArray(data.devices)) throw new Error('invalid_response')
      // The Web route is authoritative for peers. Keep only fields needed by the
      // panel; do not retain account details or merge the legacy session list.
      const google = data.joined && data.login_provider === 'google'
      return {
        joined: data.joined,
        plugin_update: data.plugin_update,
        login_provider: google ? 'google' : null,
        has_hub: typeof data.hub_url === 'string' && Boolean(data.hub_url.trim()),
        hub_url: typeof data.hub_url === 'string' ? googleHubAddress(data.hub_url) : '',
        web_error: data.web_error ? errorMessage({ message: typeof data.web_error === 'string' ? data.web_error : undefined }) : '',
        vpn_profiles: google && Array.isArray(data.vpn_profiles) ? data.vpn_profiles : [],
        connection_settings: google && ['auto', 'hub'].includes(data.connection_settings?.route) &&
          Number.isSafeInteger(data.connection_settings.revision) ? data.connection_settings : null,
        devices: google ? data.devices.filter((dev) => dev && typeof dev.device_id === 'string' && dev.device_id &&
          (dev.status === 'online' || dev.status === 'offline') && typeof dev.web_enabled === 'boolean')
          .map(({ device_id, device_name, status, web_enabled, paired, account_device, enrolled_at, vpn_profile, route, diagnostics }) => ({ vpn_profile, device_id, device_name, status, web_enabled, account_device, enrolled_at, paired: paired === true, route, diagnostics })) : [],
      }
    }

    async function readPanel(signal) {
      // Paired tabs and portal tabs both have a fresh 128-bit origin label.
      // Keep older targets on the remote panel even when they cannot report their version.
      if (remoteView) {
        try {
          const context = await request(VIEW_CONTEXT, signal)
          if (context.view === 'remote') {
            return { route: Object.hasOwn(VIEW_ROUTES, context.route) ? context.route : null,
              plugin_update: context.plugin_update }
          }
        } catch (error) {
          if (error.status !== 404 && error.message !== 'invalid_response') throw error
        }
        return {}
      }
      return statusValue(await request(STATUS_PATH, signal))
    }

    function closeTab(tab) {
      try { if (tab && !tab.closed) tab.close() } catch { /* tab no longer accessible */ }
    }

    function reserveTab() {
      let tab
      try {
        // Must run during the trusted click. noopener here would lose the handle
        // needed to navigate/close the blank tab after the local request resolves.
        tab = window.open('about:blank', '_blank')
        if (!tab || tab.closed) return null
        tab.opener = null
        if (tab.opener === null) return tab
      } catch { /* fallback uses a separate click with no opener */ }
      closeTab(tab)
      return null
    }

    function cancelLoad(instance) {
      const controller = instance.load
      if (!controller) return false
      instance.load = null
      controller.abort()
      return true
    }

    function usePanelRequests() {
      const [web, setWeb] = useState(INITIAL)
      const [busy, setBusy] = useState(false)
      const [feedback, setFeedback] = useState(null)
      const panel = useRef(null)
      const root = useRef(null)

      const refresh = useCallback(async () => {
        const instance = panel.current
        if (!instance || instance.action || instance.load || !instance.visible || window.document?.hidden) return
        const controller = new AbortController()
        instance.load = controller
        const current = () => panel.current === instance && instance.load === controller
        setWeb((view) => ({ ...view, loading: true }))
        try {
          const value = await readPanel(controller.signal)
          if (current()) {
            setWeb({ value, loading: false, error: '' })
            if (value.login_provider === 'google') {
              setFeedback((feedback) => feedback?.scope === 'google' ? null : feedback)
            }
          }
        } catch (error) {
          if (current()) setWeb((view) => ({ ...view, loading: false, error: errorMessage(error) }))
        } finally {
          if (current()) instance.load = null
        }
      }, [])

      useEffect(() => {
        const instance = { load: null, action: null, visible: !window.IntersectionObserver || !root.current || root.current.getClientRects().length > 0 }
        panel.current = instance
        void refresh()
        let observer
        if (root.current && window.IntersectionObserver) {
          observer = new window.IntersectionObserver(([entry]) => {
            const wasVisible = instance.visible
            instance.visible = entry.isIntersecting
            if (!wasVisible && instance.visible) void refresh()
          })
          observer.observe(root.current)
        }
        const timer = window.setInterval(() => void refresh(), 15000)
        const onFocus = () => { void refresh() }
        window.document?.addEventListener('visibilitychange', onFocus)
        window.addEventListener('focus', onFocus)
        window.addEventListener('online', onFocus)
        return () => {
          panel.current = null
          observer?.disconnect()
          window.clearInterval(timer)
          window.document?.removeEventListener('visibilitychange', onFocus)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('online', onFocus)
          cancelLoad(instance)
          instance.action?.controller.abort()
          closeTab(instance.action?.tab)
        }
      }, [refresh])

      async function run(scope, perform) {
        const instance = panel.current
        if (!instance || instance.action) return
        const action = { controller: new AbortController(), tab: null }
        instance.action = action
        const current = () => panel.current === instance && instance.action === action
        // A GET started before a mutation may describe the old state even if it
        // arrives last. Cancel it and compare request identity before committing.
        if (cancelLoad(instance)) setWeb((view) => ({ ...view, loading: false }))
        setBusy(true)
        setFeedback(null)
        try {
          const finish = await perform(action)
          if (current()) setFeedback({ scope, ...finish() })
        } catch (error) {
          if (current()) setFeedback({ scope, text: errorMessage(error), error: true, recheck: error?.message === 'update_changed' })
        } finally {
          closeTab(action.tab)
          if (current()) {
            instance.action = null
            setBusy(false)
            void refresh()
          }
        }
      }

      const clearFeedback = (scope) => setFeedback((feedback) => feedback?.scope === scope ? null : feedback)
      const setPluginUpdate = update => setWeb(view => ({ ...view, value: { ...view.value, plugin_update: update } }))
      return { root, web, busy, feedback, refresh, run, clearFeedback, setPluginUpdate }
    }

    function button(text, props, primary = false) {
      const style = { ...S.btn, ...(primary ? S.primary : null), opacity: props.disabled ? 0.6 : 1, cursor: props.disabled ? 'not-allowed' : 'pointer' }
      return h('button', { type: 'button', style, ...props }, text)
    }

    function field(label, props) {
      return h('label', { style: S.field }, label, h('input', { style: S.input, autoComplete: 'off', ...props }))
    }

    function message(text, error = false) {
      return h('p', { role: error ? 'alert' : 'status', style: error ? S.error : S.meta }, text)
    }

    function deviceName(device) { return typeof device.device_name === 'string' && device.device_name ? device.device_name : '未命名设备' }
    function ready(device) { return device.status === 'online' && device.web_enabled === true && device.paired }

    const RELEASES = 'https://github.com/4dmoonlight/dsh-bridge-plugin/releases'
    const STABLE = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
    function UpdateDialog({ update, remote, canInstall, busy, onInstall, onClose, feedback }) {
      const dialog = useRef(null)
      useEffect(() => {
        const node = dialog.current
        if (!node) return
        node.showModal()
        return () => node.close()
      }, [])
      const file = 'dsh-cross-device-' + update.available + '.tgz'
      const asset = RELEASES + '/download/' + update.tag + '/' + file
      const profile = !remote && /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(update.profile || '') ? update.profile : null
      return h('dialog', { ref: dialog, 'aria-label': '插件更新', onCancel: e => { e.preventDefault(); if (!busy) onClose() },
        style: { maxWidth: 'min(420px, 85vw)', border: '1px solid #999', borderRadius: 8, padding: 18 } },
        h('h2', { style: S.heading }, remote ? '受控 Mac 的跨设备插件有新版本' : '跨设备插件有新版本'),
        h('p', {}, update.current + ' → ' + update.available),
        h('a', { href: RELEASES + '/tag/' + update.tag, target: '_blank', rel: 'noopener noreferrer' }, '查看 GitHub 发布说明'),
        h('p', { style: S.meta }, remote ? '安装后，请在受控 Mac 上重启 DSH 以启用新版。' : '安装到当前 DSH 配置后，重启 DSH 即可使用新版。'),
        h('details', {}, h('summary', {}, remote ? '在受控 Mac 上手动安装' : '手动安装'),
          h('a', { href: asset, target: '_blank', rel: 'noopener noreferrer' }, '下载安装包'),
          profile && h('p', { style: S.meta }, '也可以在终端执行'),
          profile && h('code', { style: { overflowWrap: 'anywhere' } }, 'dsh plugin --profile ' + profile + ' add ' + asset)),
        feedback?.error ? message(feedback.text, true) : null,
        !canInstall ? message(remote ? '受控 Mac 当前不支持一键升级。' : '请在本机回环地址打开 DSH，或手动安装。') : null,
        h('div', { style: { ...S.row, marginTop: 12 } },
          canInstall ? button(busy ? '正在处理…' : remote ? '在受控 Mac 上安装' : '一键升级', { disabled: busy, onClick: onInstall }, true) : null,
          button('稍后', { disabled: busy, onClick: onClose })))
    }

    function PluginUpdates({ update, remote = false, readOnly = false, run, busy, feedback, stale, onChecked }) {
      const [show, setShow] = useState(false)
      const [dismissed, setDismissed] = useState('')
      const key = 'dsh-cross-device.dismissed-update'
      let saved
      try { saved = window.localStorage?.getItem(key) } catch {}
      const notice = feedback?.scope === 'update' ? feedback : null
      const available = !update.failed && !notice?.recheck && STABLE.test(update.available) && typeof update.tag === 'string' &&
        update.tag.startsWith('plugin-v') && STABLE.test(update.tag.slice('plugin-v'.length)) ? update.available : null
      const latest = STABLE.test(update.latest) ? update.latest : STABLE.test(update.available) ? update.available : null
      const installedVersion = update.installed || notice?.installed
      const installed = STABLE.test(installedVersion) && installedVersion !== update.current ? installedVersion : null
      const pending = busy || update.installing
      const canInstall = update.can_install === true && (remote || ['localhost', '127.0.0.1', '[::1]'].includes(viewHost))
      function dismiss() {
        try { window.localStorage?.setItem(key, available) } catch {}
        setDismissed(available)
        setShow(false)
      }
      function check() {
        if (readOnly || pending || stale || update.checking) return
        void run('update', async ({ controller }) => {
          const result = await request(remote ? TARGET_CHECK : '/web/update/check', controller.signal, {})
          if (!STABLE.test(result.current)) throw new Error('invalid_response')
          return () => {
            onChecked(result)
            setShow(Boolean(result.available) && !result.failed)
            return {}
          }
        })
      }
      function install() {
        if (readOnly || !canInstall || !available || installed || pending || stale) return
        void run('update', async ({ controller }) => {
          const result = await request(remote ? TARGET_INSTALL : '/web/update/install', controller.signal, { version: available })
          requireOk(result)
          if (result.installed !== available) throw new Error('invalid_response')
          return () => { setShow(false); return { installed: result.installed } }
        })
      }
      return h('section', { style: S.section, 'aria-label': '插件版本' },
        h('div', { style: S.head }, h('h2', { style: S.heading }, remote ? '受控 Mac 的跨设备插件' : '本机的跨设备插件'),
          readOnly ? null : button('检查更新', { disabled: pending || stale || update.checking, onClick: check })),
        message('当前运行版本：' + update.current),
        message((update.failed && latest ? '上次查到的发布版本：' : '最新发布版本：') +
          (latest || (update.failed ? '暂时无法获取' : update.checking ? '正在检查…' :
            update.checked && update.latest === null ? '暂无插件发布' : '尚未获取'))),
        stale ? message('无法刷新插件状态，请重新连接后再试。', true) : null,
        update.failed ? message('检查发布版本失败，请稍后重新检查。', true) : null,
        notice?.text ? message(notice.text, notice.error) : null,
        installed ? message('已安装 ' + installed + (remote ? '，请在受控 Mac 上重启 DSH 以启用新版。' : '，请重启 DSH 以启用新版。')) :
          update.installing ? message(remote ? '正在受控 Mac 上安装…' : '正在安装…') : null,
        available && !installed && !readOnly && !stale ? button('查看更新', { disabled: pending, onClick: () => setShow(true) }) : null,
        available && !installed && !readOnly && !stale && (show || (dismissed !== available && saved !== available))
          ? h(UpdateDialog, { update, remote, canInstall, busy: pending, onInstall: install, onClose: dismiss, feedback: notice }) : null)
    }

    function MobilePairing({ run, busy, feedback, clearFeedback }) {
      const [advanced, setAdvanced] = useState(false)
      const [saved, setSaved] = useState(null)
      const [address, setAddress] = useState('')
      const qr = feedback?.scope === 'mobile' && feedback.image
      const enable = feedback?.scope === 'mobile' && feedback.enable
      useEffect(() => {
        if (!qr) return
        const timer = window.setTimeout(() => clearFeedback('mobile'), 120000)
        return () => window.clearTimeout(timer)
      }, [qr])

      function generate() {
        void run('mobile', async ({ controller }) => {
          let data
          try {
            const status = enable
              ? await request('/api/relay/toggle', controller.signal, { enabled: true })
              : await request('/api/relay/status', controller.signal)
            const frp = status.frp
            const flag = value => typeof value === 'boolean' ? value : null
            window.console?.info?.('[dsh-cross-device] mobile.pairing_status', {
              enabled: flag(status.enabled), pairing_denied: status.pairingPolicy === 'deny',
              frp_configured: flag(frp?.configPresent), frp_enabled: flag(frp?.enabled),
              frp_running: flag(frp?.running), frp_address_reported: typeof frp?.remoteAddress === 'string' ? Boolean(frp.remoteAddress.trim()) : null,
            })
            if (typeof status.enabled !== 'boolean' || status.applyError) throw new Error('mobile_pairing_unavailable')
            if (status.pairingPolicy === 'deny') throw new Error('mobile_pairing_denied')
            if (!status.enabled) return () => ({ enable: true })
            // Both the bundled and standalone mobile plugin issue this invitation.
            data = await request('/api/relay/pairing', controller.signal)
          } catch (error) {
            if (error.status === 404) throw new Error('mobile_plugin_missing')
            if (error.status === 409) throw new Error('mobile_routes_unavailable')
            throw error
          }
          if (data.ok !== true || typeof data.svg !== 'string' || data.svg.length > 512000 ||
              !data.svg.trimStart().startsWith('<svg')) throw new Error('mobile_pairing_unavailable')
          return () => ({ image: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(data.svg) })
        })
      }

      function toggleAdvanced() {
        setAdvanced(!advanced)
        setSaved(null)
        if (advanced) return
        void run('mobile-settings', async ({ controller }) => {
          const data = await request('/api/relay/addresses', controller.signal)
          if (data.ok !== true || typeof data.manual !== 'string') throw new Error('invalid_response')
          return () => { setAddress(data.manual); setSaved(data.manual); return {} }
        })
      }
      function saveAddress(event) {
        event.preventDefault()
        const manualLanUrl = address.trim().replace(/\/+$/, '')
        void run('mobile-settings', async ({ controller }) => {
          const result = await request('/api/relay/config', controller.signal, { manualLanUrl })
          if (result.applyError || typeof result.enabled !== 'boolean') throw new Error('mobile_settings_failed')
          return () => { setSaved(manualLanUrl); setAddress(manualLanUrl); return { text: '手动直连地址已保存。' } }
        })
      }
      const notice = feedback?.scope === 'mobile-settings' && feedback.text
      return h('section', { style: S.section, 'aria-label': 'AI-HUB 手机配对' },
        h('h2', { style: S.heading }, 'AI-HUB 手机配对'),
        qr ? h('img', { src: qr, alt: '用 AI-HUB 手机端扫描此配对二维码', style: { width: 320, maxWidth: '100%', height: 'auto' } }) : null,
        button(qr ? '收起二维码' : enable ? '启用手机连接并生成 AI-HUB 配对码' : '生成 AI-HUB 配对码',
          { disabled: busy, onClick: qr ? () => clearFeedback('mobile') : generate }, true),
        feedback?.scope === 'mobile' && feedback.error ? message(feedback.text, true) : null,
        h('div', { style: S.row },
          h('a', { href: '/api/relay/panel', target: '_blank', rel: 'noopener noreferrer' }, '管理线路和配对设备'),
          h('span', { style: S.meta }, 'FRP 设置在「自定义网络」中。')),
        h('div', { style: S.row }, button(advanced ? '收起高级设置' : '高级设置',
          { disabled: busy, onClick: toggleAdvanced, 'aria-expanded': advanced })),
        advanced ? h('div', { style: S.form },
          saved !== null ? h('form', { style: S.form, onSubmit: saveAddress },
            field('手动直连地址', { value: address, type: 'url', pattern: 'https?://.+', maxLength: 200,
              disabled: busy, onChange: e => setAddress(e.target.value) }),
            h('button', { type: 'submit', style: S.btn, disabled: busy || saved === address }, '保存地址')) : null,
          notice ? message(notice, feedback.error) : null) : null)
    }

    function VpnManager({ profiles, devices, run, busy, feedback, clearFeedback }) {
      const [shown, setShown] = useState(false)
      const [draft, setDraft] = useState(null)
      const [peers, setPeers] = useState([])
      function close() { setDraft(null); clearFeedback('vpn') }
      function edit(id) {
        void run('vpn', async ({ controller }) => {
          const { profile, peers } = await request('/web/vpn/detail', controller.signal, { id })
          if (!profile || !Array.isArray(peers) || !Array.isArray(profile.interfaces)) throw Error('invalid_response')
          const rows = Object.entries(profile.targets).map(([pin, host]) => ({ pin, host }))
          return () => {
            setDraft({ ...profile, rows: rows.length ? rows : [{ pin: '', host: '' }] })
            setPeers(peers)
            return {}
          }
        })
      }
      function change(key, value) { setDraft(old => ({ ...old, [key]: value })) }
      function changeTarget(index, key, value) {
        setDraft(old => ({ ...old, rows: old.rows.map((row, i) => i === index ? { ...row, [key]: value } : row) }))
      }
      function save() {
        if (busy || !draft) return
        void run('vpn', async ({ controller }) => {
          const { id, label, revision, interface: iface, serviceId, allowPrivateRoutes, rows } = draft
          const targets = {}
          for (const { pin, host } of rows) {
            const key = pin.trim().toLowerCase()
            if (!/^[a-f0-9]{64}$/.test(key) || !host.trim() || Object.hasOwn(targets, key)) throw Error('invalid_vpn_targets')
            targets[key] = host.trim()
          }
          requireOk(await request('/web/vpn/save', controller.signal, { id, label, revision, interface: iface, serviceId, targets, ...(allowPrivateRoutes && { allowPrivateRoutes: true }) }))
          return () => { setDraft(null); return { text: '系统 VPN 配置已保存。' } }
        })
      }
      const selected = draft?.interfaces.find(s => s.interface === draft.interface && s.id === draft.serviceId)
      function chooseInterface(iface) {
        const service = draft.interfaces.find(s => s.interface === iface)
        setDraft(old => ({ ...old, interface: iface, serviceId: service?.id || '' }))
      }
      return h('section', { style: S.section, 'aria-label': 'VPN 配置' },
        button(shown ? '收起 VPN 配置' : '管理 VPN 配置', { disabled: busy,
          'aria-expanded': shown, onClick: () => { close(); setShown(!shown) } }),
        shown && !draft ? h('div', { style: S.form },
          ...profiles.map(p => button(p.label + ' · 查看或编辑', { key: p.id, disabled: busy, onClick: () => edit(p.id) })),
          button('添加 VPN 配置', { disabled: busy, onClick: () => edit('') })) : null,
        shown && draft ? h('div', { style: S.form },
          h('h3', { style: S.heading }, draft.revision ? '编辑 VPN 配置' : '添加 VPN 配置'),
          field('配置名称', { value: draft.label, maxLength: 80, disabled: busy, onChange: e => change('label', e.target.value) }),
          h('label', { style: S.field }, '已连接的系统 VPN 接口',
            h('select', { 'aria-label': '已连接的系统 VPN 接口', value: selected?.interface || '', disabled: busy,
              onChange: e => chooseInterface(e.target.value) },
              h('option', { value: '' }, '选择接口'),
              ...draft.interfaces.map(s => h('option', { key: s.interface, value: s.interface }, s.name ? s.name + '（' + s.interface + '）' : s.interface + '（手动）')))),
          draft.interface && !selected ? h('p', { style: S.meta }, '已保存的 VPN 当前不可用或服务已变更，请确认连接后重新选择。') : null,
          selected && !selected.id ? h('p', { style: S.meta }, '此接口未关联可识别的系统 VPN 服务。重新连接 VPN 后请核对接口编号。') : null,
          !draft.interfaces.length ? h('p', { style: S.meta }, '未检测到可用接口。请在 macOS 中连接 VPN 后重新打开配置。') : null,
          draft.mode === 'legacy' ? h('p', { style: S.meta }, '请选择已连接的系统 VPN 接口，确认目标 Mac 的内网 IP 后保存。') : null,
          h('h3', { style: S.heading }, '通过 VPN 直连的 Mac'),
          ...draft.rows.map((row, index) => h('div', { key: index, style: S.form },
            h('select', { 'aria-label': '选择已配对的 Mac', disabled: busy, value: peers.some(p => p.fingerprint === row.pin) ? row.pin : '',
              onChange: e => changeTarget(index, 'pin', e.target.value) },
              h('option', { value: '' }, '手动填写设备指纹'),
              ...peers.map(p => h('option', { value: p.fingerprint, key: p.device_id },
                devices.find(d => d.device_id === p.device_id)?.device_name || p.device_id))),
            field('设备证书指纹（SHA-256）', { value: row.pin, maxLength: 64, disabled: busy, onChange: e => changeTarget(index, 'pin', e.target.value) }),
            field('Mac 内网 IP 地址', { value: row.host, disabled: busy, onChange: e => changeTarget(index, 'host', e.target.value) }),
            draft.rows.length > 1 ? button('移除此目标', { disabled: busy, onClick: () => change('rows', draft.rows.filter((_, i) => i !== index)) }) : null)),
          button('添加目标 Mac', { disabled: busy || draft.rows.length >= 64, onClick: () => change('rows', [...draft.rows, { pin: '', host: '' }]) }),
          h('label', { style: S.row },
            h('input', { type: 'checkbox', checked: draft.allowPrivateRoutes === true, disabled: busy,
              onChange: e => change('allowPrivateRoutes', e.target.checked) }), '允许其他应用使用系统 VPN 的内网分流路由'),
          h('p', { style: S.meta }, '普通上网继续走原有网络。勾选后，其他应用访问 VPN 分配的私有网段时也会走所选隧道。'),
          button('保存配置', { disabled: busy || !draft.label.trim() || !selected ||
            draft.rows.some(r => !r.pin.trim() || !r.host.trim()), onClick: save }, true),
          button('取消', { disabled: busy, onClick: close })) : null,
        shown && feedback?.scope === 'vpn' && feedback.text ? message(feedback.text, feedback.error) : null)
    }

    function DevicesPanel() {
      const { root, web, busy, feedback, refresh, run, clearFeedback, setPluginUpdate } = usePanelRequests()
      const [hub, setHub] = useState('')
      const data = web.value
      if (remoteView) {
        return h('div', { ref: root, style: S.wrap }, h('div', { style: S.page },
          h('h1', { style: S.heading }, '跨设备'),
          h('section', { style: S.section, 'aria-label': '远程连接状态' },
            h('h2', { style: S.heading }, '正在远程控制这台 Mac'),
            message('当前连接线路：' + (web.error || !data?.route ? '暂时无法确认' : VIEW_ROUTES[data.route])),
            web.error ? button('重新获取线路', { disabled: web.loading, onClick: () => void refresh() }) : null),
          STABLE.test(data?.plugin_update?.current)
            ? h(PluginUpdates, { update: data.plugin_update, remote: true, readOnly: !pairedView || !['vpn', 'frp', 'hub'].includes(data.route),
              run, busy, feedback, stale: Boolean(web.error), onChecked: setPluginUpdate })
            : message(data ? '受控 Mac 未提供插件版本，无法从此窗口检查或安装更新。' :
              web.error ? '暂时无法读取受控 Mac 的插件版本。' : '正在读取受控 Mac 的插件版本…')))
      }
      const googleSignedIn = data?.login_provider === 'google'
      const statusError = web.error || data?.web_error || ''
      const devices = !statusError && googleSignedIn ? data.devices : []
      const notice = feedback?.scope === 'web' ? feedback : null
      const offer = notice?.link && devices.some((dev) => dev.device_id === notice.link.deviceId && ready(dev)) ? notice.link : null
      const webDisabled = busy || web.loading || Boolean(web.error)
      const hubFixed = data?.joined || data?.has_hub
      const googleHub = hubFixed ? data.hub_url : googleHubAddress(hub)
      const googleNotice = !googleSignedIn && feedback?.scope === 'google' &&
        (feedback.hub === undefined || feedback.hub === googleHub) ? feedback : null
      function changeRoute(route) {
        if (webDisabled || !data.connection_settings) return
        void run('settings', async ({ controller }) => {
          requireOk(await request('/web/settings', controller.signal, { route, revision: data.connection_settings.revision }))
          return () => ({ text: '连接方式已保存，下次连接时生效。' })
        })
      }

      function startGoogle() {
        if (webDisabled || googleSignedIn || !googleHub) return
        void run('google', async (action) => {
          action.tab = reserveTab()
          const result = await request(GOOGLE_START_PATH, action.controller.signal, { hub_url: googleHub }).catch((error) => {
            if (error?.status === 404 && ['not_found', 'http_404'].includes(error.message)) throw new Error('google_not_configured')
            throw error
          })
          return () => {
            const url = googleAuthorizationUrl(result.authorization_url)
            if (!url) throw new Error('invalid_google_authorization_url')
            if (!action.tab) return {
              text: '浏览器阻止了弹出窗口。请点击下方链接，在新标签页完成 Google 登录。',
              // The explicit link lives only in this panel, never in browser storage.
              href: url.href, hub: googleHub,
            }
            if (action.tab.closed) throw new Error('popup_closed')
            action.tab.location.replace(url.href)
            action.tab = null // Leave the sign-in tab to the user. Check only local status.
            return { text: '请在新标签页完成 Google 登录，再返回这里。登录状态会自动刷新。', hub: googleHub }
          }
        })
      }

      function revokeDevice(device) {
        if (!window.confirm('从同账号设备中撤销「' + deviceName(device) + '」并断开它的所有连接？')) return
        void run('web', async ({ controller }) => {
          requireOk(await request('/web/revoke', controller.signal, { device_id: device.device_id }))
          return () => ({ text: '已撤销设备并断开连接。' })
        })
      }

      function chooseVpn(device, profile) {
        void run('web', async ({ controller }) => {
          requireOk(await request('/web/vpn', controller.signal, { device_id: device.device_id, profile }))
          return () => ({ text: '已保存，下次连接生效。' })
        })
      }

      function openDevice(device) {
        if (webDisabled || !devices.includes(device) || !ready(device)) return
        void run('web', async (action) => {
          action.tab = reserveTab()
          const result = await request('/web/open', action.controller.signal, { device_id: device.device_id })
          return () => {
            const url = relayEntryUrl(result.entry_url)
            if (!url) throw new Error('invalid_entry_url')
            if (!action.tab) return {
              text: '浏览器未能预先打开标签页，请点击下方按钮继续。',
              link: { href: url.href, deviceId: device.device_id, name: deviceName(device) },
            }
            if (action.tab.closed) throw new Error('popup_closed')
            action.tab.location.replace(url.href)
            action.tab = null // This tab now belongs to the user, not to panel cleanup.
            return { text: '已发起打开远端 DSH Web。' }
          }
        })
      }

      function continueOpen() {
        if (!offer || webDisabled) return
        // This second click is a trusted gesture. Keep the secret out of the
        // rendered DOM, including link previews, and out of the opener tab.
        clearFeedback('web')
        try { window.open(offer.href, '_blank', 'noopener,noreferrer') } catch { /* never expose the entry URL in an error */ }
      }

      return h('div', { ref: root, style: S.wrap }, h('div', { style: S.page },
        h('div', { style: S.head },
          h('h1', { style: { ...S.heading, fontSize: 15 } }, '跨设备'),
          button(web.loading ? '刷新中…' : '刷新', { disabled: busy || web.loading, onClick: () => void refresh() }),
        ),
        web.loading && !data ? message('正在加载跨设备状态…') : null,
        data ? h('section', { 'aria-label': 'Google 登录', style: S.section },
          h('h2', { style: S.heading }, 'Google 登录'),
          h('p', { style: S.meta }, '登录后自动同步同账号的设备和连接设置。在线设备之间可使用 DSH 所有者权限打开 Web。'),
          googleSignedIn ? message('已通过 Google 登录 · ' + data.hub_url) : h('div', { style: S.form },
            data.joined ? h('p', { style: S.meta }, '请将现有 Web 身份关联到 Google 账号，以使用远程控制。') : null,
            hubFixed ? h('p', { style: S.meta }, '登录将使用已配置的中继。') :
              field('中继地址（Hub）', { type: 'url', value: hub, disabled: busy, placeholder: 'https://hub.example.com', onChange: (event) => {
                setHub(event.target.value)
                clearFeedback('google')
              } }),
            (hubFixed || hub.trim()) && !googleHub ? message('Google 登录需要不带路径的 HTTPS 中继根地址；只有本机回环中继可使用 HTTP。', true) : null,
            button('使用 Google 登录', { disabled: webDisabled || !googleHub, onClick: startGoogle }, true),
          ),
          googleNotice ? message(googleNotice.text, googleNotice.error) : null,
          googleNotice?.href ? h('a', { href: googleNotice.href, target: '_blank', rel: 'noopener noreferrer' }, '在新标签页继续 Google 登录') : null,
        ) : null,
        statusError ? h('div', { style: S.row }, message('读取跨设备状态失败。' + statusError, true),
          button('重试', { disabled: busy || web.loading, onClick: () => void refresh() })) : null,
        googleSignedIn && !statusError ? h('section', { style: S.section, 'aria-label': '连接设置' },
          data.connection_settings ? h('label', { style: S.row }, '同账号连接方式',
            h('select', { value: data.connection_settings.route, disabled: webDisabled, onChange: e => changeRoute(e.target.value) },
              h('option', { value: 'auto' }, '自动选择'),
              h('option', { value: 'hub' }, '仅使用加密 Hub 中继'))) : message('升级 Hub 后即可同步连接设置。'),
          feedback?.scope === 'settings' ? message(feedback.text, feedback.error) : null) : null,
        googleSignedIn ? h(VpnManager, { profiles: data.vpn_profiles, devices: data.devices, run, busy, feedback, clearFeedback }) : null,
        data ? h(MobilePairing, { run, busy, feedback, clearFeedback }) : null,
        googleSignedIn ? h('section', { 'aria-label': '同账号设备', 'aria-busy': web.loading, style: S.section },
          h('h2', { style: S.heading }, '同账号设备'),
          h('p', { style: S.meta }, '同账号的新版本设备可直接连接。'),
          !statusError && devices.length === 0 ? message('尚未发现同账号的其他设备。') : null,
          devices.length ? h('ul', { role: 'list', style: S.list }, devices.map((device) => h('li', { key: device.device_id, style: S.device },
            h('div', { style: { ...S.row, minWidth: 0 } },
              h('span', { style: S.dot(device.status === 'online'), 'aria-hidden': true }),
              h('span', { style: S.name }, deviceName(device)),
              h('span', { style: S.tag }, device.status === 'online' ? '在线' : '离线'),
              h('select', { 'aria-label': deviceName(device) + ' 的 VPN 配置', style: { ...S.btn, marginLeft: 'auto' },
                disabled: busy || data.connection_settings?.route === 'hub', value: device.vpn_profile || '', onChange: e => chooseVpn(device, e.target.value) },
                h('option', { value: '' }, '不使用 VPN'),
                ...data.vpn_profiles.map(p => h('option', { key: p.id, value: p.id }, p.requires_setup ? p.label + '（需配置系统 VPN）' : p.label))),
              !device.web_enabled ? h('span', { style: S.tag }, '远程连接未就绪') : null,
            ),
            device.route ? message('当前线路：' + routeName(device.route) + ' · 端到端加密') : null,
            device.diagnostics ? message('最近连接 ' + routeName(device.diagnostics.last_route) + ' · ' + device.diagnostics.elapsed_ms + ' ms' +
              (device.diagnostics.fallback_reason ? ' · ' + (routeReasons[device.diagnostics.fallback_reason] || '线路切换') : '') +
              (device.diagnostics.connection_id ? ' · 日志编号 ' + device.diagnostics.connection_id : '')) : null,
            device.account_device && Date.now() - device.enrolled_at < 86400000 ? message('新加入的设备 · ' + deviceName(device)) : null,
            device.account_device ? button('撤销设备', { disabled: busy, onClick: () => revokeDevice(device) }) : null,
            button('打开 Web', { disabled: webDisabled || !ready(device), 'aria-label': '在新标签页打开 ' + deviceName(device) + ' 的 DSH Web', onClick: () => openDevice(device) }),
          ))) : null,
        ) : null,
        STABLE.test(data?.plugin_update?.current) ? h(PluginUpdates, { update: data.plugin_update, run, busy, feedback,
          stale: Boolean(web.error), onChecked: setPluginUpdate }) : null,
        busy ? message('正在处理…') : null,
        notice ? message(notice.text, notice.error) : null,
        offer ? button('在新标签页继续打开 ' + offer.name + ' 的 DSH Web', { disabled: webDisabled, onClick: continueOpen }) : null,
      ))
    }

    // 侧边栏图标栏里的一格:组件会被当作「图标」渲染,只放一个小符号。
    function CrossDeviceIcon() {
      return h(
        'div',
        {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            width: '100%', height: '100%', fontSize: 15, lineHeight: 1,
          },
          title: '跨设备',
        },
        '⇄',
      )
    }

    return {
      // 必须声明依赖服务:否则 apply(ctx) 里 ctx.slots 是 undefined,
      // 调用 ctx.slots.inject(...) 抛 TypeError,整个客户端插件静默失败。
      inject: ['slots'],
      apply(ctx) {
        // 内容页:sidebar.panellist 是「图标栏」(组件会被当图标渲染),真正的内容必须
        // 注册到 main 插槽;两者配合——图标点一下打开这个页面。
        const KEY = 'cross-device'
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: KEY,
              order: 100,
              label: () => '跨设备',
            },
            DevicesPanel,
          ),
        )
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: KEY,
              order: 10,
              label: () => '跨设备',
            },
            CrossDeviceIcon,
          ),
        )
      },
    }
  },
})
