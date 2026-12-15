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
    const GOOGLE_ORIGIN = 'https://accounts.google.com'
    const GOOGLE_AUTH_PATH = '/o/oauth2/v2/auth'
    const STATUS_PATH = '/web/status'
    const VIEW_CONTEXT = '/plugins/dsh-cross-device/view-context.json'
    const TARGET_CHECK = '/plugins/dsh-cross-device/update/check'
    const TARGET_INSTALL = '/plugins/dsh-cross-device/update/install'
    const viewHost = new URL(window.location.origin).hostname
    const localView = ['localhost', '127.0.0.1', '[::1]'].includes(viewHost)
    const remoteView = /^[a-f0-9]{32}\./.test(viewHost)
    const pairedView = /^[a-f0-9]{32}\.dsh-relay\.localhost$/.test(viewHost)
    const PATH_OPTIONS = { lan: '局域网直连', ipv6: 'IPv6 直连', xtcp: 'FRP XTCP', tailcat: 'Tailcat',
      webrtc: 'WebRTC', iroh: 'iroh QUIC', frp: 'FRP 中转', hub: 'Hub 中继' }
    const VIEW_ROUTES = { ...PATH_OPTIONS, portal: 'Hub 中继（浏览器门户）' }
    const INITIAL = { value: null, loading: true, error: '' }

    // DSH loads this module without a CSS build step. Keep all rules local to the panel.
    const panelCSS = `
      .dsh-bridge {
        --bg: light-dark(#f5f5f7, #19191b);
        --card: light-dark(#fff, #262628);
        --ink: var(--dsw-alias-label-primary, light-dark(#1d1d1f, #f5f5f7));
        --muted: light-dark(#5b5b64, #c0c0c9);
        --line: light-dark(#e1e1e6, #414144);
        --fill: light-dark(#efeff3, #38383c);
        --accent: light-dark(#005ebd, #88c2ff);
        --danger: light-dark(#ad2230, #ff9fa4);
        --signal: light-dark(#116b49, #61da9a);
        height: 100%; overflow: auto; scroll-padding-top: 84px; container: bridge / inline-size; isolation: isolate;
        background: var(--bg); color: var(--ink); overflow-wrap: anywhere;
        font: 400 max(14px, var(--dsh-content-font-size, 14px))/1.5 var(--dsh-font-family-text, -apple-system, system-ui, sans-serif);
      }
      :root:not([data-ds-theme-source]) .dsh-bridge { color-scheme: light dark }
      :root body[data-ds-dark-theme] .dsh-bridge { color-scheme: dark }
      .dsh-bridge *, .dsh-bridge *::before { box-sizing: border-box; min-width: 0 }
      .dsh-bridge :is(h1,h2,h3,p,ul) { margin: 0; padding: 0 }
      .dsh-bridge h1 { font-size: 1.6em; line-height: 1.25; letter-spacing: -.03em; font-weight: 700 }
      .dsh-bridge :is(h2,h3) { font-size: 1em; font-weight: 600; line-height: 1.45 }
      .dsh-bridge svg { flex: none; display: block }
      .dsh-bridge .page { width: min(100%, 808px); margin: auto; padding: 0 clamp(14px, 4cqi, 32px) 40px }
      .dsh-bridge .head, .dsh-bridge .row, .dsh-bridge .title {
        display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
      }
      .dsh-bridge .head { justify-content: space-between }
      .dsh-bridge .title { flex-wrap: nowrap }
      .dsh-bridge .toolbar .title { max-width: 100% }
      .dsh-bridge .toolbar { position: sticky; top: 0; z-index: 2; background: var(--bg); padding: 20px 0 16px }
      .dsh-bridge .mark {
        display: grid; place-items: center; width: 36px; height: 36px; flex: none;
        border-radius: 10px; color: white; background: linear-gradient(#369aff, #0060d5);
        box-shadow: inset 0 1px 1px #ffffff66, 0 2px 4px #005fc327;
      }
      .dsh-bridge .group { margin-bottom: 26px }
      .dsh-bridge .caption { margin: 0 4px 10px }
      .dsh-bridge .caption:is(h2), .dsh-bridge .caption h2 { font-size: 1.08em }
      .dsh-bridge .card {
        border: 1px solid var(--line); border-radius: 15px; background: var(--card);
        box-shadow: 0 1px 2px #00000006; list-style: none;
      }
      .dsh-bridge .inset { padding: 16px 20px }
      .dsh-bridge .card > .inset + .inset { border-top: 1px solid var(--line) }
      .dsh-bridge .stack { display: flex; flex-direction: column; align-items: stretch; gap: 10px }
      .dsh-bridge .meta, .dsh-bridge .error { color: var(--muted); font-size: max(13px, .9em); font-weight: 400 }
      .dsh-bridge .error, .dsh-bridge button.danger { color: var(--danger) }
      .dsh-bridge .feedback { margin: 10px 0 }
      .dsh-bridge .empty { text-wrap: balance; text-align: center; padding: 28px 16px; color: var(--muted) }
      .dsh-bridge .empty svg { margin: 0 auto 8px }
      .dsh-bridge :is(button,select,input,summary) { font: inherit; accent-color: var(--accent); max-width: 100% }
      .dsh-bridge :is(button,select,input,.more > summary) {
        min-height: 32px; border: 1px solid transparent; border-radius: 9px; padding: 5px 11px;
        font-size: max(13px, .93em); color: var(--ink); background: var(--fill); line-height: 1.45;
      }
      .dsh-bridge :is(button,summary,select) { cursor: pointer }
      .dsh-bridge button, .dsh-bridge .more > summary {
        display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-weight: 500; white-space: normal;
      }
      .dsh-bridge :is(button,select,.more > summary):hover:not(:disabled) { filter: brightness(.94) }
      .dsh-bridge :is(button,summary):active:not(:disabled) { filter: brightness(.86) }
      .dsh-bridge :is(button,input,select):disabled { cursor: default; opacity: .57 }
      .dsh-bridge button.primary:not(:disabled) { background: #06c; color: white; box-shadow: inset 0 1px 0 #ffffff30, 0 1px 2px #00559922 }
      .dsh-bridge button.primary:disabled { color: var(--muted); opacity: 1 }
      .dsh-bridge button.refresh { background: var(--card); border-color: var(--line); border-radius: 20px }
      .dsh-bridge :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px }
      .dsh-bridge a { color: var(--accent); text-underline-offset: 3px }
      .dsh-bridge .device { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 22px; padding-block: 20px }
      .dsh-bridge .identity { flex: 1 1 154px; display: flex; align-items: center; gap: 12px }
      .dsh-bridge .computer {
        box-sizing: content-box; padding: 9px; border-radius: 12px; flex: none;
        color: var(--accent); background: color-mix(in srgb, currentColor 9%, var(--card));
      }
      .dsh-bridge .device:focus-within { background: color-mix(in srgb, var(--accent) 5%, transparent); border-radius: 14px }
      .dsh-bridge .device h3 { font-size: 1.14em; overflow-wrap: anywhere }
      .dsh-bridge .path-picker { max-width: 100%; margin-inline-start: auto; font-variant-numeric: tabular-nums }
      .dsh-bridge .path-trigger { text-align: start; padding: 6px 10px; gap: 10px; min-height: 36px }
      .dsh-bridge .path-trigger .chevron { color: var(--muted); transform: rotate(90deg) }
      .dsh-bridge .path-trigger[aria-expanded=true] .chevron { transform: rotate(-90deg) }
      .dsh-bridge .reading { display: grid; gap: 1px; line-height: 1.3 }
      .dsh-bridge .reading .metric { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px }
      .dsh-bridge .reading strong { color: var(--ink); font-size: 1.18em; font-weight: 600; white-space: nowrap }
      .dsh-bridge .path-menu {
        position: fixed; inset: auto; z-index: 3; margin: 0; padding: 6px; width: min(22em, 100vw - 20px);
        border: 1px solid var(--line); border-radius: 15px; background: var(--card); color: var(--ink);
        overflow: auto; overscroll-behavior: contain; box-shadow: 0 10px 36px #0002, 0 2px 8px #0001;
      }
      .dsh-bridge .path-menu button {
        display: grid; grid-template-columns: 16px minmax(0, 1fr) auto auto; gap: 7px; width: 100%;
        padding: 6px 8px; text-align: start; background: transparent; font-weight: 400;
      }
      .dsh-bridge .path-menu button[aria-checked=true], .dsh-bridge .path-menu .retest { color: var(--accent); font-weight: 600 }
      .dsh-bridge .path-menu button:is(:hover,:focus-visible) { background: var(--fill); filter: none }
      .dsh-bridge .path-menu button:focus-visible { outline-offset: -2px }
      .dsh-bridge .path-menu .recommended { color: var(--signal); font-size: .95em; font-weight: 500 }
      .dsh-bridge .path-menu .path-name { text-wrap: balance }
      .dsh-bridge .path-menu .timing { justify-self: end; white-space: nowrap }
      .dsh-bridge .path-menu [role=separator] { border-top: 1px solid var(--line); margin: 5px 7px }
      .dsh-bridge .path-menu p { padding: 4px 9px }
      .dsh-bridge .path-menu button[aria-disabled=true] { color: var(--muted); font-weight: 400; cursor: default }
      .dsh-bridge .path-menu button[aria-disabled=true]:hover { background: transparent }
      .dsh-bridge .transfer { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums }
      .dsh-bridge .transfer svg { color: var(--accent) }
      .dsh-bridge .transfer.down svg { color: var(--signal) }
      .dsh-bridge .traffic { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 18px }
      .dsh-bridge .device-detail { flex-basis: 100%; display: flex; gap: 8px 18px; align-items: center; flex-wrap: wrap; padding-inline-start: 54px }
      .dsh-bridge .device-detail .info { margin-inline-start: auto }
      .dsh-bridge .device-detail .info[open] { flex-basis: 100% }
      .dsh-bridge .usage { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9em), 1fr)); gap: 14px; font-variant-numeric: tabular-nums }
      .dsh-bridge .usage > div { display: grid; gap: 4px; justify-items: start }
      .dsh-bridge .usage strong { color: var(--ink); font-size: 1.32em; line-height: 1.3; font-weight: 600; letter-spacing: -.02em }
      .dsh-bridge .usage .transfer { font-size: 1em }
      .dsh-bridge .log-id { cursor: text; user-select: all; font-size: max(12px, .9em) }
      .dsh-bridge .availability { font-variant-numeric: tabular-nums; font-weight: 500 }
      .dsh-bridge .diagnostics { display: grid; gap: 5px; padding-block-start: 6px; user-select: text }
      .dsh-bridge .report-header { gap: 14px; align-items: center }
      .dsh-bridge .report-header > :first-child { flex: 1 1 17em }
      .dsh-bridge .totals { display: flex; flex-wrap: wrap; gap: 10px 24px; font-variant-numeric: tabular-nums }
      .dsh-bridge .totals span { white-space: nowrap }
      .dsh-bridge .event-list .event-timing { display: inline-block }
      .dsh-bridge .totals strong { color: var(--ink); font-size: 1.1em; font-weight: 600 }
      .dsh-bridge .event-list { max-height: 20rem; overflow: auto; list-style: none; user-select: text }
      .dsh-bridge .event-list li { display: grid; gap: 5px; padding-block: 14px; border-top: 1px solid var(--line); font-variant-numeric: tabular-nums }
      .dsh-bridge .event-list code { font-size: .95em }
      .dsh-bridge .info summary { line-height: 2.2; width: fit-content; max-width: 100% }
      .dsh-bridge .info summary:hover { color: var(--accent) }
      .dsh-bridge .offline { color: var(--muted); background: var(--fill) }
      .dsh-bridge .status { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 3px }
      .dsh-bridge .status::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #939399 }
      .dsh-bridge .online::before { background: var(--signal) }
      .dsh-bridge .actions { margin-inline-start: auto; justify-content: flex-end; gap: 8px; max-width: 100% }
      .dsh-bridge .more { position: relative; flex: none }
      .dsh-bridge .more > summary { padding: 0; width: 32px; border-radius: 50%; list-style: none }
      .dsh-bridge .more > summary::-webkit-details-marker { display: none }
      .dsh-bridge .popover {
        position: absolute; z-index: 1; top: calc(100% + 5px); right: 0; width: min(200px, 75cqi);
        background: var(--card); border: 1px solid var(--line); padding: 5px; border-radius: 12px; box-shadow: 0 6px 24px #0002;
      }
      .dsh-bridge .popover button { width: 100%; justify-content: flex-start; background: transparent }
      .dsh-bridge .popover button:hover { background: var(--fill) }
      .dsh-bridge .info { font-variant-numeric: tabular-nums }
      .dsh-bridge .version-panel { padding: 16px 20px; gap: 8px }
      .dsh-bridge .versions { padding-inline-start: 28px }
      .dsh-bridge .setting-icon { color: var(--muted) }
      .dsh-bridge button.disclose { width: 100%; background: transparent; font-size: 1em; font-weight: 400; padding: 0; justify-content: space-between }
      .dsh-bridge button.disclose:hover:not(:disabled) { color: var(--accent) }
      .dsh-bridge .disclose[aria-expanded=true] .chevron { transform: rotate(90deg) }
      .dsh-bridge .editor { border-top: 1px solid var(--line); margin-top: 12px; padding-top: 16px; gap: 14px }
      .dsh-bridge .field { display: grid; gap: 5px; font-size: .95em }
      .dsh-bridge .field input {
        width: 100%; background: var(--bg); border-color: var(--line); padding: 8px 10px; font-size: 1em;
      }
      .dsh-bridge .versions { gap: 4px 18px; font-variant-numeric: tabular-nums }
      .dsh-bridge dialog {
        margin: auto; padding: 22px; width: min(410px, 92vw); max-height: 90vh; overflow: auto;
        background: var(--card); color: var(--ink); border: 1px solid var(--line); border-radius: 20px; box-shadow: 0 16px 60px #0003;
      }
      .dsh-bridge dialog::backdrop { background: #10102055 }
      .dsh-bridge dialog h2 { font-size: 1.2em }
      .dsh-bridge dialog code { display: block; background: var(--fill); padding: 10px; border-radius: 8px; white-space: pre-wrap }
      .dsh-bridge .footer { justify-content: flex-end; margin-top: 8px }
      @supports (backdrop-filter: blur(16px)) {
        @media (prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) {
          .dsh-bridge .toolbar, .dsh-bridge .popover, .dsh-bridge .path-menu {
            background: color-mix(in srgb, var(--glass, var(--bg)) 86%, transparent);
            backdrop-filter: blur(20px) saturate(1.35);
          }
          .dsh-bridge .popover, .dsh-bridge .path-menu { --glass: var(--card) }
        }
      }
      @media (prefers-reduced-motion: no-preference) {
        .dsh-bridge :is(button,.chevron) { transition: filter .14s, transform .16s }
        .dsh-bridge dialog[open] { animation: bridge-appear .16s ease-out }
        @keyframes bridge-appear { from { opacity: .3; transform: translateY(5px) } }
      }
      @media (prefers-contrast: more) {
        .dsh-bridge { --muted: var(--ink); --line: var(--ink) }
        .dsh-bridge :is(button,select,input,summary) { border-color: currentColor }
      }
      @media (pointer: coarse) {
        .dsh-bridge :is(button,select,input,.more > summary), .dsh-bridge .path-trigger { min-height: 44px }
        .dsh-bridge .more > summary { width: 44px }
      }
      @container bridge (max-width: 640px) {
        .dsh-bridge .device { column-gap: 12px }
        .dsh-bridge .device .actions { width: 100% }
        .dsh-bridge .device .primary { flex: 1 0 auto }
      }
      @container bridge (max-width: 390px) {
        .dsh-bridge .footer > button { flex: 1 1 auto }
      }
      @container bridge (max-width: 540px) {
        .dsh-bridge .toolbar { padding: 14px 0 }
        .dsh-bridge .inset { padding: 13px }
        .dsh-bridge .identity { flex-basis: min(140px, 45%); gap: 8px }
        .dsh-bridge .path-picker { max-width: 50% }
        .dsh-bridge .path-trigger { padding-inline: 8px; gap: 5px }
        .dsh-bridge .actions { width: 100% }
        .dsh-bridge .device-detail, .dsh-bridge .versions { padding: 0 }
        .dsh-bridge .device-detail .info { margin-inline-start: 0 }
        .dsh-bridge .usage { grid-template-columns: 1fr 1fr }
        .dsh-bridge .usage > div:first-child { grid-column: 1 / -1 }
        .dsh-bridge .actions .primary { flex: 1 0 auto }
        .dsh-bridge .toolbar h1 { font-size: 1.3em }
        .dsh-bridge .report-header > :first-child { flex-basis: 100% }
        .dsh-bridge .totals { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; text-align: center }
        .dsh-bridge .totals span { white-space: normal }
        .dsh-bridge .totals strong { display: block; margin-top: 4px }
        .dsh-bridge .report-header button { margin-inline-start: auto }
      }
      @container bridge (max-width: 20em) {
        .dsh-bridge .identity { flex-basis: 100% }
        .dsh-bridge .path-picker { width: 100%; max-width: none }
        .dsh-bridge .path-trigger { width: 100%; justify-content: space-between }
        .dsh-bridge .reading { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center }
      }
    `

    const paths = {
      bridge: 'M3 8h17l-4-4m5 12H4l4 4',
      refresh: 'M20 10a8 8 0 1 0-1 6M20 4v6h-6',
      mac: 'M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM2 13.5h20M10 17l-1 4m5-4 1 4M7 21h10',
      more: 'M5 12h.1M12 12h.1M19 12h.1',
      arrow: 'M6 18 18 6M7 6h11v11',
      chevron: 'm9 5 7 7-7 7',
      check: 'm4 12 5 5L20 6',
      activity: 'M2 12h5l3-8 4 16 3-8h5',
      upload: 'M12 20V4m-6 6 6-6 6 6',
      download: 'M12 4v16m-6-6 6 6 6-6',
      account: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM15 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM5.5 18q6.5-8 13 0',
      update: 'M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
    }
    function icon(name, size = 18, className = '') {
      return h('svg', { className, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: name === 'more' ? 3 : 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[name] }))
    }

    const ERRORS = {
      update_busy: '已有升级正在进行。',
      update_changed: '可安装版本已变化，请重新检查更新。',
      update_invalid: '安装包校验失败，请重新检查更新。',
      update_manual: '请在运行该插件的 Mac 上手动安装。',
      update_install_failed: '安装未完成。请重试或在运行该插件的 Mac 上手动安装。',
      update_download_failed: '无法从 GitHub 下载安装包，请稍后重试。',
      diagnostics_unsupported: '当前 Hub 尚未支持连接诊断，请先升级 Hub。',
      diagnostics_unavailable: '暂时无法读取 Hub 诊断记录，请稍后重试。',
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

    const channelNames = { ...PATH_OPTIONS, lan: '局域网', ipv6: 'IPv6', frp: 'FRP', hub: 'Hub', xtcp: 'XTCP' }
    const kindLabels = { direct: '直连', relay: '中继', unknown: '未确认' }
    function pathKind(route, kind) {
      // Only these fixed paths are unambiguous on older runtimes. A protocol
      // name or a short RTT cannot establish that a negotiated path is direct.
      if (route === 'frp' || route === 'hub') return 'relay'
      if (kind === undefined && (route === 'lan' || route === 'ipv6')) return 'direct'
      return kind === 'direct' || kind === 'relay' ? kind : 'unknown'
    }
    function pathLabel(route, kind) {
      if (!Object.hasOwn(channelNames, route)) return '未知'
      const join = route === 'lan' && kind === 'direct' ? '' : ' '
      return channelNames[route] + join + kindLabels[kind]
    }
    function reportedPath(route, kind) {
      if (!Object.hasOwn(VIEW_ROUTES, route)) return
      if (route === 'portal') return VIEW_ROUTES[route]
      if (kind === undefined) return VIEW_ROUTES[route] + (pathKind(route) === 'unknown' ? ' 未确认' : '')
      return pathLabel(route, pathKind(route, kind))
    }
    const routeReasons = {
      timeout: '连接超时', refused: '端口拒绝连接', dns: '域名解析失败', unreachable: '网络不可达',
      authentication: '设备认证失败', unavailable: '线路不可用', cooldown: 'FRP 暂缓重试', frp_slow: 'Hub 先就绪',
      closed: '连接已关闭', helper_missing: '网络组件未就绪', no_address: '没有可用地址',
      negotiation: '线路协商失败', unsupported: '当前环境不支持此线路',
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
      const response = await fetch(targetUpdate || route === VIEW_CONTEXT ? route : API + route, {
        method: post ? 'POST' : 'GET',
        headers: post ? { 'x-cross-device': '1', 'content-type': 'application/json' } : { 'x-cross-device': '1' },
        body: post ? JSON.stringify(payload) : undefined,
        credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
        // These routes require the real browser Origin even under a no-referrer document policy.
        ...(targetUpdate || [GOOGLE_START_PATH, '/web/revoke', '/web/diagnostics', '/web/latency', '/web/update/install'].includes(route) ? { referrerPolicy: 'origin' } : null),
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

    const validRtt = ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 60_000
    const iceTypes = new Set(['host', 'srflx', 'prflx', 'relay'])
    function sampleDetails(row) {
      return [
        [2, 3].includes(row?.rtt_samples) && '采样 ' + row.rtt_samples + ' 次',
        validRtt(row?.rtt_spread_ms) && '波动 ' + row.rtt_spread_ms + ' ms',
      ].filter(Boolean).join(' · ')
    }

    function pathReading(route, row) {
      const kind = pathKind(route, row?.path_kind)
      const label = pathLabel(route, kind)
      const details = [sampleDetails(row)]
      if (route === 'webrtc') {
        // Display only the selected ICE candidate types, never candidate
        // strings, addresses or interface names. ICE RTT is a separate check.
        if (iceTypes.has(row?.local_type) && iceTypes.has(row?.remote_type)) {
          details.push('ICE 类型（本机 → 对端）' + row.local_type + ' → ' + row.remote_type)
        }
        if (validRtt(row?.ice_rtt_ms) && row.ice_rtt_ms > 0) details.push('ICE 往返 ' + row.ice_rtt_ms + ' ms')
        if (row?.local_tunnel === true) details.push('本机 ICE 候选来自隧道接口')
      }
      return { kind, label, ms: validRtt(row?.rtt_ms) ? row.rtt_ms : undefined, details: details.filter(Boolean).join(' · ') }
    }

    function readSurvey(data) {
      // A Hub-only preview from 0.5.4 has no routes array or cooldown.
      if (!Array.isArray(data.routes) && data.hub_rtt_ms === undefined && !Array.isArray(data.route_failures)) return
      const paths = new Map()
      const failures = new Map()
      for (const row of Array.isArray(data.routes) ? data.routes : []) {
        if (typeof row?.route === 'string' && Object.hasOwn(PATH_OPTIONS, row.route) && validRtt(row.rtt_ms)) {
          paths.set(row.route, pathReading(row.route, row))
        }
      }
      if (!paths.has('hub') && validRtt(data.hub_rtt_ms)) {
        paths.set('hub', pathReading('hub', { rtt_ms: data.hub_rtt_ms }))
      }
      for (const row of Array.isArray(data.route_failures) ? data.route_failures : []) {
        if (typeof row?.route === 'string' && Object.hasOwn(PATH_OPTIONS, row.route) &&
            typeof row.reason === 'string' && Object.hasOwn(routeReasons, row.reason) && !paths.has(row.route)) {
          failures.set(row.route, routeReasons[row.reason])
        }
      }
      const retry = Number.isSafeInteger(data.retry_ms) && data.retry_ms >= 0 ? data.retry_ms : 60_001
      const recommended = paths.has(data.recommended_route) ? data.recommended_route : undefined
      return { paths, failures, recommended, multi: data.route_preview === true, retryAt: Date.now() + retry }
    }

    let statusSequence = 0
    function statusValue(data, sequence) {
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
        devices: google ? data.devices.filter((dev) => dev && typeof dev.device_id === 'string' && dev.device_id &&
          (dev.status === 'online' || dev.status === 'offline') && typeof dev.web_enabled === 'boolean')
          .map(({ device_id, device_name, status, web_enabled, paired, account_device, enrolled_at, route, diagnostics, can_ping, ...rest }) => ({
            device_id, device_name, status, web_enabled, account_device, enrolled_at, paired: paired === true,
            route, diagnostics, sequence, can_ping: localView && can_ping === true,
            survey: route && !Array.isArray(rest.routes) ? undefined : readSurvey(rest),
            route_preview: typeof rest.route_preview === 'boolean' ? rest.route_preview : undefined,
          })) : [],
      }
    }

    async function readPanel(signal) {
      // Paired tabs and portal tabs both have a fresh 128-bit origin label.
      // Keep older targets on the remote panel even when they cannot report their version.
      if (remoteView) {
        try {
          const context = await request(VIEW_CONTEXT, signal)
          if (context.view === 'remote') {
            const route = Object.hasOwn(VIEW_ROUTES, context.route) ? context.route : null
            return { route, path: reportedPath(route, context.path_kind), plugin_update: context.plugin_update }
          }
        } catch (error) {
          if (error.status !== 404 && error.message !== 'invalid_response') throw error
        }
        return {}
      }
      const sequence = ++statusSequence
      return statusValue(await request(STATUS_PATH, signal), sequence)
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
      return h('button', { type: 'button', className: primary ? 'primary' : undefined, ...props }, text)
    }

    function panel(root, refresh, ...content) {
      return h('div', { ref: root, className: 'dsh-bridge' },
        h('style', {}, panelCSS),
        h('div', { className: 'page' },
          h('header', { className: 'toolbar head' },
            h('div', { className: 'title' }, h('span', { className: 'mark' }, icon('bridge', 24)), h('h1', {}, '跨设备')),
            refresh),
          ...content))
    }

    function field(label, props) {
      return h('label', { className: 'field' }, label, h('input', { autoComplete: 'off', ...props }))
    }

    function message(text, error = false) {
      return h('p', { role: error ? 'alert' : 'status', className: error ? 'error' : 'meta' }, text)
    }

    function deviceName(device) { return typeof device.device_name === 'string' && device.device_name ? device.device_name : '未命名设备' }
    function ready(device) { return device.status === 'online' && device.web_enabled === true && device.paired }

    const RELEASES = 'https://github.com/4dmoonlight/dsh-bridge-plugin/releases'
    const STABLE = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
    // Legacy DSH processes can serve a newer panel without reloading the
    // backend. Its version is a hint only, never proof of a disk installation.
    const PANEL_VERSION = '0.5.7'
    function newerVersion(value, base) {
      const parts = base.split('.').map(Number)
      return value.split('.').map((part, i) => Number(part) - parts[i]).find(n => n !== 0) > 0
    }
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
      return h('dialog', { ref: dialog, 'aria-label': '插件更新', onCancel: e => { e.preventDefault(); if (!busy) onClose() } },
        h('div', { className: 'stack' },
          h('div', { className: 'title' }, h('span', { className: 'mark' }, icon('update', 22)),
            h('div', {}, h('h2', {}, remote ? '受控 Mac 的跨设备插件有新版本' : '跨设备插件有新版本'),
              h('p', { className: 'meta' }, (update.installed || update.current) + ' → ' + update.available))),
          h('a', { href: RELEASES + '/tag/' + update.tag, target: '_blank', rel: 'noopener noreferrer' }, '查看 GitHub 发布说明'),
          h('p', { className: 'meta' }, remote ? '安装后，请在受控 Mac 上重启 DSH 以启用新版。' : '安装到当前 DSH 配置后，重启 DSH 即可使用新版。'),
          h('details', {}, h('summary', {}, remote ? '在受控 Mac 上手动安装' : '手动安装'),
            h('a', { href: asset, target: '_blank', rel: 'noopener noreferrer' }, '下载安装包'),
            profile && h('p', { className: 'meta' }, '也可以在终端执行'),
            profile && h('code', {}, 'dsh plugin --profile ' + profile + ' add ' + asset)),
          feedback?.error ? message(feedback.text, true) : null,
          !canInstall ? message(remote ? '受控 Mac 当前不支持一键升级。' : '请在本机回环地址打开 DSH，或手动安装。') : null,
          h('div', { className: 'row footer' },
            button('稍后', { disabled: busy, onClick: onClose }),
            canInstall ? button(busy ? '正在处理…' : remote ? '在受控 Mac 上安装' : '一键升级', { disabled: busy, onClick: onInstall }, true) : null)))
    }

    function PluginUpdates({ update, remote = false, readOnly = false, run, busy, feedback, stale, onChecked }) {
      const [show, setShow] = useState(false)
      const [dismissed, setDismissed] = useState('')
      const key = 'dsh-cross-device.dismissed-update'
      let saved
      try { saved = window.localStorage?.getItem(key) } catch {}
      const notice = feedback?.scope === 'update' ? feedback : null
      const latest = STABLE.test(update.latest) ? update.latest : STABLE.test(update.available) ? update.available : null
      const installed = STABLE.test(update.installed) ? update.installed : STABLE.test(notice?.installed) ? notice.installed : null
      const panelAhead = !installed && newerVersion(PANEL_VERSION, update.current)
      const baseVersion = installed || (panelAhead ? PANEL_VERSION : update.current)
      const available = !update.failed && !notice?.recheck && STABLE.test(update.available) &&
        newerVersion(update.available, baseVersion) && newerVersion(update.available, update.current) &&
        typeof update.tag === 'string' && update.tag.startsWith('plugin-v') &&
        STABLE.test(update.tag.slice('plugin-v'.length)) ? update.available : null
      const restart = remote ? '请在受控 Mac 上重启 DSH Web' : '请重启 DSH Web'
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
        if (readOnly || !canInstall || !available || pending || stale) return
        void run('update', async ({ controller }) => {
          const result = await request(remote ? TARGET_INSTALL : '/web/update/install', controller.signal, { version: available })
          requireOk(result)
          if (result.installed !== available) throw new Error('invalid_response')
          return () => { setShow(false); return { installed: result.installed } }
        })
      }
      return h('section', { className: 'group card stack version-panel', 'aria-label': '插件版本' },
        h('div', { className: 'head' }, h('h2', { className: 'title' }, icon('update', 18, 'setting-icon'), remote ? '受控 Mac 的跨设备插件' : '本机的跨设备插件'),
          readOnly ? null : button('检查更新', { disabled: pending || stale || update.checking, onClick: check })),
        h('div', { className: 'row versions' },
          message('当前运行版本：' + update.current),
          message((update.failed && latest ? '上次查到的发布版本：' : '最新发布版本：') +
            (latest || (update.failed ? '暂时无法获取' : update.checking ? '正在检查…' :
              update.checked && update.latest === null ? '暂无插件发布' : '尚未获取')))),
        stale ? message('无法刷新插件状态，请重新连接后再试。', true) : null,
        update.failed ? message('检查发布版本失败，请稍后重新检查。', true) : null,
        notice?.text ? message(notice.text, notice.error) : null,
        update.installing ? message(remote ? '正在受控 Mac 上安装…' : '正在安装…') :
          installed && installed !== update.current ? message('已安装 ' + installed + '，' + restart + ' 后生效。') :
          panelAhead ? message('面板版本为 ' + PANEL_VERSION + '，后台尚未重新加载。' + restart + ' 并刷新页面。') : null,
        available && !readOnly && !stale ? button('查看更新', { disabled: pending, onClick: () => setShow(true) }) : null,
        available && !readOnly && !stale && (show || (dismissed !== available && saved !== available))
          ? h(UpdateDialog, { update: { ...update, installed }, remote, canInstall, busy: pending, onInstall: install, onClose: dismiss, feedback: notice }) : null)
    }

    const eventNames = {
      'host.ready': '被控端已上线', 'host.retry': '被控端准备重连', 'frp.host_retry': 'FRP 准备重连',
      'frp.listener_failed': 'FRP 监听失败', 'paths.failed': '线路协商失败', 'paths.ready': '候选线路已就绪',
      'route.start': '开始尝试线路', 'route.measured': '已测量线路', 'route.selected': '选定线路', 'route.closed': '线路关闭',
      'route.failed': '尝试线路失败', 'route.fallback': '回退到中转', 'route.skipped': '跳过线路', 'route.traffic': '连接流量',
      'carrier.accept': '接受连接', 'carrier.rejected': '拒绝连接', 'view.lease_received': '获得连接授权',
      'view.opened': '远程连接成功', 'view.failed': '远程连接失败', 'view.renewed': '连接授权已续期',
      'view.renew_failed': '连接续期失败', 'presence.failed': '心跳上报失败', 'presence.recovered': '心跳恢复',
      'device.enrolled': '新设备加入', 'device.revoked': '设备已撤销', 'pair.enrolled': '已保存配对',
      'state.snapshot': '读取设备列表', 'state.resync': '重新同步设备列表', 'state.catchup': '更新设备状态',
    }

    function hasTraffic(row) {
      return [row?.upload_bytes, row?.download_bytes].every(n => Number.isSafeInteger(n) && n >= 0)
    }

    function formatBytes(bytes) {
      const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
      let i = 0
      while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i++ }
      return Number(bytes.toFixed(i && bytes < 100 ? 1 : 0)) + ' ' + units[i]
    }

    function transfer(row, down) {
      const label = down ? '下载' : '上传'
      const bytes = down ? row.download_bytes : row.upload_bytes
      return h('span', { className: 'transfer' + (down ? ' down' : ''), title: label + ' ' + bytes + ' B' },
        icon(down ? 'download' : 'upload', 15), label + ' ' + formatBytes(bytes))
    }

    function Traffic({ row, label }) {
      if (!hasTraffic(row)) return null
      return h('div', { className: 'traffic meta' }, label && h('span', {}, label), transfer(row, false), transfer(row, true))
    }

    function Usage({ row }) {
      if (!hasTraffic(row)) return null
      const stat = (label, bytes, symbol) => h('div', {},
        h('span', { className: 'transfer' + (symbol === 'download' ? ' down' : '') }, symbol && icon(symbol, 16), label),
        h('strong', { title: bytes + ' B' }, formatBytes(bytes)))
      return h('div', { className: 'usage meta', 'aria-label': '近 24 小时已上报流量' },
        stat('已上报总流量', row.upload_bytes + row.download_bytes),
        stat('上传', row.upload_bytes, 'upload'), stat('下载', row.download_bytes, 'download'))
    }

    function ConnectionDiagnostics({ legacy, update }) {
      const [view, setView] = useState(null)
      const pending = useRef(null)
      useEffect(() => () => pending.current?.abort(), [])
      async function load() {
        if (pending.current) return
        const controller = new AbortController()
        pending.current = controller
        setView(INITIAL)
        try {
          const data = await request('/web/diagnostics', controller.signal, {})
          if (!Array.isArray(data.recent) || ![data.opened, data.failed, data.fallback].every(Number.isSafeInteger)) {
            throw Error('invalid_response')
          }
          if (!controller.signal.aborted) setView({ value: data })
        } catch (error) {
          if (!controller.signal.aborted) {
            // The plugin maps a Hub 404 to diagnostics_unsupported. An unmapped
            // 404 comes from the local host, often after an in-place upgrade.
            const missing = error.status === 404 && error.message !== 'diagnostics_unsupported'
            setView({ error: missing ? '本机诊断接口未加载。请重启 DSH Web，再刷新页面。' : errorMessage(error) })
          }
        } finally {
          if (pending.current === controller) pending.current = null
        }
      }
      function toggle() {
        if (!view) return void load()
        pending.current?.abort()
        pending.current = null
        setView(null)
      }
      const report = view?.value
      if (legacy) {
        const installed = STABLE.test(update.installed) && update.installed !== update.current
        return h('section', { className: 'card group inset stack', 'aria-label': '连接诊断' },
          h('div', { className: 'title' }, icon('activity', 18, 'setting-icon'), '连接诊断'),
          message(installed
            ? '已安装 ' + update.installed + '，本机仍在运行 ' + update.current + '。请重启 DSH Web 并刷新页面，启用连接诊断和本机选线。'
            : '本机正在运行 ' + update.current + '，请更新插件并重启 DSH Web，启用连接诊断和本机选线。'))
      }
      const total = (label, value) => h('span', {}, label + ' ', h('strong', {}, value + ' 次'))
      return h('section', { className: 'card group inset', 'aria-label': '连接诊断' },
        h('button', { type: 'button', className: 'disclose', 'aria-expanded': Boolean(view), onClick: toggle },
          h('span', { className: 'title' }, icon('activity', 18, 'setting-icon'), '连接诊断（近 24 小时）'),
          icon('chevron', 16, 'chevron')),
        view ? h('div', { className: 'editor stack', 'aria-busy': Boolean(view.loading) },
          report && h(Usage, { row: report.traffic }),
          h('div', { className: 'head report-header' },
            view.loading ? message('正在读取连接诊断…') : view.error ? message(view.error, true) :
              h('div', { className: 'meta totals', role: 'status', 'aria-label': '同账号设备' },
                total('连接成功', report.opened), total('连接失败', report.failed), total('回退到中转', report.fallback)),
            button('刷新诊断', { disabled: view.loading, onClick: load })),
          report && !report.recent.length ? message('近 24 小时没有上报记录。') : null,
          report?.recent.length ? h('ul', { className: 'event-list', tabIndex: 0, 'aria-label': '最近上报的连接事件' },
            report.recent.map((row, index) => {
              const when = Number.isFinite(row.time) ? new Date(row.time).toLocaleString('zh-CN') : ''
              const info = [when, row.device, row.version, Number.isFinite(row.elapsed_ms) ? row.elapsed_ms + ' ms' : ''].filter(Boolean)
              const measurements = [validRtt(row.rtt_ms) && '往返延迟 ' + row.rtt_ms + ' ms', sampleDetails(row)].filter(Boolean)
              const path = row.path_kind !== undefined || row.event === 'route.measured' || row.event === 'route.selected'
                ? reportedPath(row.route, row.path_kind) : VIEW_ROUTES[row.route]
              const status = [Object.hasOwn(eventNames, row.event) ? eventNames[row.event] : '其他事件',
                Object.hasOwn(VIEW_ROUTES, row.route) && path,
                Object.hasOwn(routeReasons, row.reason) && routeReasons[row.reason]]
              return h('li', { key: index }, h('p', {}, status.filter(Boolean).join(' · ')),
                h('p', { className: 'meta' }, info.join(' · '),
                  measurements.map((value, i) => h('span', { key: value, className: 'event-timing' },
                    (info.length || i ? ' · ' : '') + value))),
                row.event === 'route.traffic' ? h(Traffic, { row }) : null,
                row.connection_id ? h('p', { className: 'meta' }, '日志编号 ', h('code', { className: 'log-id' }, row.connection_id)) : null)
            })) : null) : null)
    }

    function deviceActions(device, busy, revokeDevice) {
      const label = deviceName(device) + ' 的更多操作'
      function close(details) {
        details.open = false
        details.querySelector('summary').focus()
      }
      return h('details', {
        className: 'more',
        onBlur: e => {
          if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false
        },
        onKeyDown: e => {
          if (e.key === 'Escape' && e.currentTarget.open) {
            e.stopPropagation()
            close(e.currentTarget)
          }
        },
      },
      h('summary', { 'aria-label': label, title: label, onClick: e => e.currentTarget.focus() }, icon('more')),
      h('div', { className: 'popover' },
        button('撤销设备', { className: 'danger', disabled: busy, onMouseDown: e => e.preventDefault(), onClick: e => {
          close(e.currentTarget.closest('details'))
          revokeDevice(device)
        } })))
    }

    const oldPathKey = 'dsh-cross-device.preferred-path'
    const pathKey = id => oldPathKey + '.' + id
    function savedPath(id) {
      try {
        const value = window.localStorage?.getItem(pathKey(id)) ?? window.localStorage?.getItem(oldPathKey)
        if (Object.hasOwn(PATH_OPTIONS, value)) return value
      } catch {}
      return ''
    }

    // Copy an explicit local preference once. Later peers start on automatic.
    function migratePaths(devices) {
      if (!devices?.length) return
      try {
        const storage = window.localStorage
        const path = storage?.getItem(oldPathKey)
        if (!path || !Object.hasOwn(PATH_OPTIONS, path)) return
        for (const { device_id } of devices) {
          if (storage.getItem(pathKey(device_id)) === null) storage.setItem(pathKey(device_id), path)
        }
        storage.removeItem(oldPathKey)
      } catch {}
    }

    function usePathMenu() {
      const root = useRef(null)
      const [expanded, setExpanded] = useState(false)
      function dismiss() {
        setExpanded(false)
        root.current?.querySelector('button').focus()
      }
      useEffect(() => {
        const container = root.current
        if (!expanded || !container) return
        const trigger = container.querySelector('button')
        const menu = container.querySelector('[role=menu]')
        // Render above the host's scrolling and clipping containers, keeping
        // the menu adjacent to the button on short screens and while scrolling.
        menu.showPopover?.()
        function position() {
          const rect = trigger.getBoundingClientRect()
          const above = rect.top - 16
          const below = window.innerHeight - rect.bottom - 16
          const flip = below < menu.scrollHeight + 2 && above > below
          const left = Math.max(10, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 10))
          Object.assign(menu.style, {
            left: left + 'px', top: flip ? 'auto' : rect.bottom + 6 + 'px',
            bottom: flip ? window.innerHeight - rect.top + 6 + 'px' : 'auto',
            maxHeight: Math.max(0, flip ? above : below) + 'px',
          })
        }
        function outside(event) {
          if (!container.contains(event.target)) setExpanded(false)
        }
        position()
        menu.querySelector('[aria-checked=true]')?.focus()
        window.document.addEventListener('pointerdown', outside, true)
        window.addEventListener('resize', position)
        window.addEventListener('scroll', position, true)
        return () => {
          window.document.removeEventListener('pointerdown', outside, true)
          window.removeEventListener('resize', position)
          window.removeEventListener('scroll', position, true)
        }
      }, [expanded])

      function onKeyDown(event) {
        if (expanded && event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          dismiss()
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        if (!expanded) return setExpanded(true)
        const items = [...event.currentTarget.querySelectorAll('[role^=menuitem]')]
        const index = items.indexOf(event.target) + (event.key === 'ArrowUp' ? -1 : 1)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + items.length) % items.length
        items[next]?.focus()
      }
      const onBlur = e => { if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false) }
      return { expanded, dismiss, toggle: () => setExpanded(!expanded), wrapper: { ref: root, onKeyDown, onBlur } }
    }

    function Retest({ survey, pending, measure }) {
      const [, redraw] = useState(0)
      const seconds = Math.max(0, Math.ceil(((survey?.retryAt || 0) - Date.now()) / 1000))
      const countdown = !pending && seconds > 0
      useEffect(() => {
        if (!countdown) return
        const timer = window.setInterval(() => redraw(n => n + 1), 1000)
        return () => window.clearInterval(timer)
      }, [countdown])
      return h('button', { type: 'button', role: 'menuitem', tabIndex: -1, className: 'retest',
        'aria-disabled': pending || countdown, onClick: measure },
        icon('refresh', 15), pending ? '测速中…' : survey ? '重新测速' : '测速',
        h('span', {}), countdown ? h('span', { className: 'timing' }, seconds + ' 秒后') : null)
    }

    function PathPicker({ device, preferred, choose, allowHub }) {
      const menu = usePathMenu()
      const connected = Boolean(device.route)
      const canMeasure = !connected && device.can_ping
      const controller = useRef(null)
      const nextAuto = useRef(0)
      const ignoreThrough = useRef(0)
      const [pending, setPending] = useState(canMeasure && !device.survey)
      const [sample, setSample] = useState(device.survey)
      const survey = connected ? device.survey : sample

      function measure() {
        if (!canMeasure || controller.current || survey?.retryAt > Date.now() || window.document?.hidden) return
        const requestController = new AbortController()
        controller.current = requestController
        setPending(true)
        function finish(data) {
          if (controller.current !== requestController) return
          controller.current = null
          // A poll started during the test may return the previous ranking
          // after the new readings have already reached the open menu.
          ignoreThrough.current = statusSequence
          const result = readSurvey(data) || readSurvey({ routes: [], route_preview: device.route_preview })
          // If we miss every intervening status poll (e.g. a sleeping Mac),
          // expire the successful result locally too. Failures need a manual retry.
          nextAuto.current = result.paths.size ? Date.now() + 10 * 60_000 : Infinity
          setSample(result)
          setPending(false)
        }
        request('/web/latency', requestController.signal, { device_id: device.device_id })
          .then(finish, () => finish({}))
      }
      // Polls and menu changes must not abort an in-flight survey.
      useEffect(() => {
        if (!canMeasure) setPending(false)
        return () => {
          controller.current?.abort()
          controller.current = null
          nextAuto.current = 0
          ignoreThrough.current = 0
        }
      }, [canMeasure, device.device_id])
      useEffect(() => {
        if (!canMeasure || controller.current || device.sequence <= ignoreThrough.current) return
        if (device.survey) {
          // Once the backend confirms the cache, its disappearance means
          // expiry or a network change. Do not loop on empty failed scans.
          // A legacy poll has no retry_ms. Don't restart its minute-long
          // timer on every poll of an unchanged Hub reading.
          if (device.route_preview !== undefined || !sample ||
              device.survey.paths.get('hub')?.ms !== sample.paths.get('hub')?.ms) {
            setSample(device.survey)
            if (device.survey.paths.size || Number.isFinite(nextAuto.current)) nextAuto.current = 0
          }
          return
        }
        // A restarted host may now support a full survey. Honor the last
        // Hub ping's cooldown, but don't keep its result for ten minutes.
        if (device.route_preview && sample?.paths.size && !sample.multi) nextAuto.current = 0
        if (window.document?.hidden || Date.now() < nextAuto.current) return
        if (sample?.retryAt > Date.now()) {
          if (sample.paths.size || sample.failures.size) {
            setSample({ ...sample, paths: new Map(), failures: new Map(), recommended: undefined })
          }
          return
        }
        setSample(undefined)
        measure()
      }, [device])

      const paths = new Map(survey?.paths)
      if (connected) {
        // A live connection can use a different ICE pair from the preview.
        // Even an unknown live kind supersedes a previous direct result.
        const stats = device.diagnostics
        paths.set(device.route, pathReading(device.route, stats?.last_route && stats.last_route !== device.route ? null : stats))
      }
      const measured = [...paths.keys()].filter(route => validRtt(paths.get(route).ms))
        .sort((a, b) => paths.get(a).ms - paths.get(b).ms)
      const routes = [...measured, ...Object.keys(PATH_OPTIONS).filter(route => !measured.includes(route))]
      const fastest = measured[0]
      // Keep the list ordered by RTT. The backend's recommendation also
      // accounts for path kind and unrounded times, which can break ties.
      const pick = survey?.recommended
      const validPick = measured.includes(pick) && paths.get(pick).kind === survey.paths.get(pick).kind
      const recommended = validPick ? pick : measured.find(route => paths.get(route).kind === 'direct') ||
        measured.find(route => paths.get(route).kind === 'unknown') || fastest
      const selected = connected ? device.route : preferred || recommended
      const path = paths.get(selected)
      const ms = path?.ms
      const hubOnly = canMeasure && !(survey?.multi ?? device.route_preview) && measured.every(route => route === 'hub')
      const reading = validRtt(ms) ? ms + ' ms' : pending ? '测速中…' : survey || connected ? '暂无数据' : ''
      const automatic = !connected && !preferred && path && !hubOnly
      const label = !preferred && hubOnly && path ? '自动 · 经 Hub' : path?.label || PATH_OPTIONS[preferred] || '自动选择'
      const title = deviceName(device) + ' 的连接线路'
      const note = connected ? '更改将在下次打开 Web 时生效。'
        : !allowHub ? (canMeasure ? '当前仅能测 Hub。' : '') + '请在本机重启 DSH Web 后再测。'
        : !canMeasure ? '暂不支持连接前测速。'
        : hubOnly ? '当前仅能测 Hub。请确认两台 Mac 都已更新插件并重启 DSH Web。'
        : !pending && !fastest ? '暂未测得延迟，仍可尝试连接。' : ''
      function option(route, name) {
        const checked = preferred === route
        const item = paths.get(route)
        const best = route && route === recommended && !hubOnly
        const quickest = route && route === fastest && validPick && item.ms < paths.get(recommended).ms
        // 0.5.4 can report a Hub RTT, but rejects an explicit Hub preference.
        const readOnly = route === 'hub' && !allowHub
        const hint = readOnly ? '重启本机 DSH Web 后可手动选择 Hub。'
          : route ? item?.details || undefined : '优先使用已确认的直连线路，必要时通过中继连接。'
        const timing = !route ? '直连优先' : validRtt(item?.ms) ? item.ms + ' ms'
          : hubOnly && route !== 'hub' ? '未测' : pending ? '测速中…'
          : survey?.failures.get(route) || (survey ? '未测得' : '—')
        return h('button', { type: 'button', key: route || 'auto', role: 'menuitemradio', tabIndex: -1,
          title: hint, 'aria-description': hint, 'aria-checked': checked, 'aria-disabled': readOnly,
          onClick: () => { if (!readOnly) { choose(route); menu.dismiss() } } },
          checked ? icon('check', 16) : h('span', {}), h('span', { className: 'path-name' }, item?.label || name),
          h('span', { className: best ? 'recommended' : 'meta' }, readOnly && !connected ? '仅测速' : best ? '推荐' : quickest ? '最快' : ''),
          h('span', { className: 'timing meta' }, timing))
      }
      return h('div', { className: 'path-picker', ...menu.wrapper },
        h('button', { type: 'button', className: 'path-trigger', 'aria-expanded': menu.expanded, 'aria-haspopup': 'menu',
          title: path?.details || undefined, 'aria-description': path?.details || undefined,
          'aria-label': [title, connected && '已连接', automatic && '自动', label, reading].filter(Boolean).join('，'), onClick: menu.toggle },
          h('span', { className: 'reading' },
            reading ? h('span', { className: 'metric' }, h(validRtt(ms) ? 'strong' : 'span', {}, reading),
              automatic ? h('span', { className: 'meta' }, '自动') : null) : null,
            h('span', { className: reading ? 'meta' : undefined }, label)),
          icon('chevron', 14, 'chevron')),
        menu.expanded ? h('div', { role: 'menu', 'aria-label': title, popover: 'manual', className: 'path-menu',
          onMouseDown: e => e.preventDefault() },
          option('', '自动选择'),
          h('div', { role: 'separator' }),
          routes.filter(route => allowHub || canMeasure || paths.has('hub') || route !== 'hub').map(route => option(route, PATH_OPTIONS[route])),
          h('div', { role: 'separator' }),
          canMeasure ? h(Retest, { survey, pending, measure }) : null,
          note ? h('p', { className: 'meta', role: 'status' }, note) : null) : null)
    }

    function DeviceRow({ device, busy, webDisabled, openDevice, revokeDevice, legacy, running }) {
      const [path, setPath] = useState(() => savedPath(device.device_id))
      const allowHub = device.route_preview !== undefined || !/^0\.5\.[0-4]$/.test(running)
      const preferred = legacy || (!allowHub && path === 'hub') ? '' : path
      function choose(route) {
        setPath(route)
        try { window.localStorage?.setItem(pathKey(device.device_id), route) } catch {}
      }
      const online = device.status === 'online'
      const diagnostics = device.diagnostics
      const latest = diagnostics && pathReading(diagnostics.last_route, diagnostics)
      const recent = diagnostics && [
        '最近连接 ' + latest.label,
        validRtt(latest.ms) && '往返延迟 ' + latest.ms + ' ms',
        Number.isFinite(diagnostics.elapsed_ms) && diagnostics.elapsed_ms >= 0 && '建连耗时 ' + diagnostics.elapsed_ms + ' ms',
      ].filter(Boolean).join(' · ')
      return h('li', { className: 'device inset' },
        h('div', { className: 'identity' },
          icon('mac', 24, online ? 'computer' : 'computer offline'),
          h('div', {},
            h('h3', {}, deviceName(device)),
            h('div', { className: 'meta status' + (online ? ' online' : '') },
              device.route ? '已连接' : online ? '在线' : '离线',
              device.route ? h('span', {}, '端到端加密') : null,
              online && !device.web_enabled ? h('span', {}, '远程连接未就绪') :
                online && !device.paired ? h('span', {}, '尚未配对，暂时无法打开 Web') : null,
              device.account_device && Date.now() - device.enrolled_at < 86400000 ? h('span', {}, '新加入的设备') : null))),
        !legacy && ready(device) ? h(PathPicker, { key: device.route ? 'active' : 'preview', device, preferred, choose, allowHub })
          : device.route ? h('span', { className: 'meta' }, pathLabel(device.route, pathKind(device.route, diagnostics?.path_kind)),
            validRtt(diagnostics?.rtt_ms) ? ' · ' + diagnostics.rtt_ms + ' ms' : '') : null,
        h('div', { className: 'row actions' },
          h('button', { type: 'button', className: 'primary', disabled: webDisabled || !ready(device),
            'aria-label': '在新标签页打开 ' + deviceName(device) + ' 的 DSH Web',
            title: !online ? '设备离线，请在目标 Mac 上启动 DSH' : !device.web_enabled ? '远程连接未就绪' : !device.paired ? '尚未配对' : undefined,
            onClick: () => openDevice(device, preferred) }, '打开 Web', icon('arrow', 15)),
          device.account_device ? deviceActions(device, busy, revokeDevice) : null),
        diagnostics ? h('div', { className: 'device-detail' },
          h(Traffic, { row: diagnostics, label: device.route ? '本次连接' : '上次连接' }),
          diagnostics.fallback_reason || diagnostics.connection_id || latest.details ? h('details', { className: 'meta info' },
            h('summary', {}, '连接详情'),
            h('div', { className: 'diagnostics' },
              h('p', {}, recent),
              latest.details ? h('p', {}, latest.details) : null,
              diagnostics.fallback_reason ? h('p', {}, routeReasons[diagnostics.fallback_reason] || '线路切换') : null,
              diagnostics.connection_id ? h('p', {}, '日志编号 ', h('code', { className: 'log-id' }, diagnostics.connection_id)) : null)) :
            recent ? h('p', { className: 'meta info' }, recent) : null) : null)
    }

    function DevicesPanel() {
      const { root, web, busy, feedback, refresh, run, clearFeedback, setPluginUpdate } = usePanelRequests()
      const [hub, setHub] = useState('')
      const data = web.value
      useEffect(() => { migratePaths(data?.devices) }, [data?.devices])
      if (remoteView) {
        return panel(root, null,
          h('section', { className: 'card group', 'aria-label': '远程连接状态' },
            h('div', { className: 'inset stack' },
              h('h2', { className: 'title' }, icon('mac', 24, 'computer'), '正在远程控制这台 Mac'),
              message('当前连接线路：' + (web.error || !data?.route ? '暂时无法确认' : data.path)),
              web.error ? button('重新获取线路', { disabled: web.loading, onClick: () => void refresh() }) : null)),
          STABLE.test(data?.plugin_update?.current)
            ? h(PluginUpdates, { update: data.plugin_update, remote: true, readOnly: data.plugin_update.read_only === true || !pairedView || !data.route || data.route === 'portal',
              run, busy, feedback, stale: Boolean(web.error), onChecked: setPluginUpdate })
            : message(data ? '受控 Mac 未提供插件版本，无法从此窗口检查或安装更新。' :
              web.error ? '暂时无法读取受控 Mac 的插件版本。' : '正在读取受控 Mac 的插件版本…'))
      }
      const googleSignedIn = data?.login_provider === 'google'
      // A newly installed browser module can load before the running DSH
      // process has restarted. Only advertise routes its backend understands.
      const running = data?.plugin_update?.current
      const legacy = STABLE.test(running) && /^0\.[0-4]\./.test(running)
      const statusError = web.error || data?.web_error || ''
      const devices = !statusError && googleSignedIn ? data.devices : []
      const notice = feedback?.scope === 'web' ? feedback : null
      const offer = notice?.link && devices.some((dev) => dev.device_id === notice.link.deviceId && ready(dev)) ? notice.link : null
      const webDisabled = busy || web.loading || Boolean(web.error)
      const hubFixed = data?.joined || data?.has_hub
      const googleHub = hubFixed ? data.hub_url : googleHubAddress(hub)
      const googleNotice = !googleSignedIn && feedback?.scope === 'google' &&
        (feedback.hub === undefined || feedback.hub === googleHub) ? feedback : null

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

      function openDevice(device, preferred) {
        if (webDisabled || !devices.includes(device) || !ready(device)) return
        void run('web', async (action) => {
          action.tab = reserveTab()
          const result = await request('/web/open', action.controller.signal, { device_id: device.device_id, ...(preferred && { preferred }) })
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

      return panel(root,
        h('button', { type: 'button', className: 'refresh', disabled: busy || web.loading, onClick: () => void refresh() },
          icon('refresh', 16), web.loading ? '刷新中…' : '刷新'),
        web.loading && !data ? message('正在加载跨设备状态…') : null,
        data && !googleSignedIn ? h('section', { 'aria-label': 'Google 登录', className: 'card group' },
          h('div', { className: 'stack inset' },
            h('h2', { className: 'title' }, icon('account', 20, 'setting-icon'), 'Google 登录'),
            h('p', { className: 'meta' }, '登录后自动同步同账号的设备。在线设备之间可使用 DSH 所有者权限打开 Web。'),
            data.joined ? h('p', { className: 'meta' }, '请将现有 Web 身份关联到 Google 账号，以使用远程控制。') : null,
            hubFixed ? h('p', { className: 'meta' }, '登录将使用已配置的中继。') :
              field('中继地址（Hub）', { type: 'url', value: hub, disabled: busy, placeholder: 'https://hub.example.com', onChange: (event) => {
                setHub(event.target.value)
                clearFeedback('google')
              } }),
            (hubFixed || hub.trim()) && !googleHub ? message('Google 登录需要不带路径的 HTTPS 中继根地址；只有本机回环中继可使用 HTTP。', true) : null,
            button('使用 Google 登录', { disabled: webDisabled || !googleHub, onClick: startGoogle }, true),
            googleNotice ? message(googleNotice.text, googleNotice.error) : null,
            googleNotice?.href ? h('a', { href: googleNotice.href, target: '_blank', rel: 'noopener noreferrer' }, '在新标签页继续 Google 登录') : null),
        ) : null,
        statusError ? h('div', { className: 'row group' }, message('读取跨设备状态失败。' + statusError, true),
          button('重试', { disabled: busy || web.loading, onClick: () => void refresh() })) : null,
        statusError && notice ? message(notice.text, notice.error) : null,
        googleSignedIn && !statusError ? h('section', { 'aria-label': '同账号设备', 'aria-busy': web.loading, className: 'group' },
          h('div', { className: 'head caption' }, h('h2', {}, '同账号设备'),
            devices.length ? h('span', { className: 'meta availability' }, devices.filter(d => d.status === 'online').length + ' / ' + devices.length + ' 在线') : null),
          devices.length ? h('ul', { role: 'list', className: 'card' },
            devices.map(device => h(DeviceRow, { key: device.device_id, device, busy, webDisabled, openDevice, revokeDevice, legacy, running }))) :
            h('div', { className: 'card empty' }, icon('mac', 32),
              h('div', {}, message('尚未发现同账号的其他设备。'), h('p', { className: 'meta' }, '在另一台 Mac 上打开「跨设备」，登录同一个 Google 账号。'))),
          notice ? h('div', { className: 'feedback' }, message(notice.text, notice.error)) : null,
          offer ? button('在新标签页继续打开 ' + offer.name + ' 的 DSH Web', { disabled: webDisabled, onClick: continueOpen }, true) : null,
        ) : null,
        googleSignedIn ? h('section', { className: 'group card inset head', 'aria-label': 'Google 登录' },
          h('span', { className: 'title' }, icon('account', 18, 'setting-icon'), '已通过 Google 登录'),
          h('span', { className: 'meta' }, data.hub_url)) : null,
        googleSignedIn && localView
          ? h(ConnectionDiagnostics, { key: data.hub_url + ':' + running, legacy, update: data.plugin_update }) : null,
        STABLE.test(data?.plugin_update?.current) ? h(PluginUpdates, { update: data.plugin_update, run, busy, feedback,
          stale: Boolean(web.error), onChecked: setPluginUpdate }) : null,
        busy ? message('正在处理…') : null,
      )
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
