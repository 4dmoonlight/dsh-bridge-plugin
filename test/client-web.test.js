import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const prefix = '/api/cross-device'
const contextUrl = '/plugins/dsh-cross-device/view-context.json'
const targetCheck = '/plugins/dsh-cross-device/update/check'
const targetInstall = '/plugins/dsh-cross-device/update/install'
const localOrigin = 'https://local.example'
const entrySecret = 'mock-relay-secret_'.padEnd(43, 'A')
const entryHost = '11111111111111111111111111111111.dsh-relay.localhost'
const entryRoot = 'http://' + entryHost + ':59182/dsh-relay-enter'
const entry = entryRoot + '#' + entrySecret
const googleStart = '/web/google/start'
const googleEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth'
const googleAuthorization = googleEndpoint + '?' + new URLSearchParams({
  client_id: 'bridge.apps.googleusercontent.com', response_type: 'code', scope: 'openid email profile',
  redirect_uri: 'https://hub.example/api/v1/web/google/callback', state: 'opaque-oauth-state'.padEnd(43, 's'),
  nonce: 'n'.repeat(43), code_challenge: 'c'.repeat(43), code_challenge_method: 'S256',
})
const peer = { paired: true, device_id: 'peer', device_name: '远程设备', status: 'online', web_enabled: true }
const status = (overrides = {}) => ({
  hub_url: 'https://hub.example/', joined: true, login_provider: 'google', web_error: null,
  remote_control_enabled: true, control_ready: false, devices: [peer], ...overrides,
})
const signedOut = (overrides = {}) => status({ joined: false, login_provider: null, devices: [], ...overrides })
const hubLabel = '中继地址（Hub）'
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done }); return { resolve, promise } }

function mount(t, route, options = {}) {
  // The unbuilt plugin only talks to the loader, React hooks and browser APIs.
  // This deliberately small harness keeps all effects and navigation offline.
  const registrations = new Map(), hooks = new Map(), listeners = new Map(), timers = new Set(), requests = []
  let frame, effects, writes = 0, stopped = false
  let panelVisible = !options.collapsed, intersect
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = hook(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [slot.value, (change) => { writes++; slot.value = typeof change === 'function' ? change(slot.value) : change }]
    },
    useRef: (current) => hook(() => ({ current })),
    useCallback: (callback) => hook(() => ({ callback })).callback,
    useEffect(effect) {
      hook(() => { const slot = {}; effects.push(() => { slot.cleanup = effect() }); return slot })
    },
  }
  function hook(create) { const index = frame.cursor++; return frame.slots[index] ??= create() }
  function expand(node) {
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      if (!hooks.has(node.type)) hooks.set(node.type, [])
      frame = { slots: hooks.get(node.type), cursor: 0 }
      return expand(node.type(node.props))
    }
    if (options.collapsed && node.props.ref) node.props.ref.current = { getClientRects: () => panelVisible ? [1] : [] }
    return { ...node, children: node.children.map(expand) }
  }
  const window = {
    console: options.console,
    location: { origin: options.origin ?? localOrigin },
    IntersectionObserver: options.collapsed && class {
      constructor(cb) { intersect = cb }
      observe() {}
      disconnect() { intersect = null }
    },
    document: { hidden: false,
      addEventListener: (name, cb) => listeners.set(name, cb), removeEventListener: name => listeners.delete(name) },
    setInterval(callback) { timers.add(callback); return callback },
    clearInterval(callback) { timers.delete(callback) },
    addEventListener(name, callback) { listeners.set(name, callback) },
    removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name) },
    confirm: options.confirm ?? (() => true),
    open: options.open ?? (() => null),
    __ModuleLoader__: { load({ factory }) {
      const plugin = factory((name) => { assert.equal(name, 'react'); return react })
      assert.ok(plugin.inject.includes('slots'))
      plugin.apply({ slots: { inject: (_name, cb) => cb(), register: (descriptor, Component) => registrations.set(descriptor.name, { descriptor, Component }) } })
    } },
  }
  async function fetch(url, init) {
    const request = { url, path: url.slice(prefix.length), init, body: init.body === undefined ? undefined : JSON.parse(init.body) }
    requests.push(request)
    const response = await route(request)
    const code = response?.http ?? 200
    return { ok: code >= 200 && code < 300, status: code, json: async () => response?.data ?? response }
  }
  runInNewContext(source, { window, fetch, URL, AbortController })
  const main = registrations.get('main')
  assert.equal(main.descriptor.key, 'cross-device')
  assert.equal(registrations.get('sidebar.panellist').descriptor.id, 'cross-device')
  function render() {
    effects = []
    const tree = expand(react.createElement(main.Component))
    for (const effect of effects) effect()
    return tree
  }
  function unmount() {
    if (stopped) return
    stopped = true
    for (const slots of hooks.values()) for (const slot of slots) slot.cleanup?.()
  }
  t.after(() => {
    unmount()
    assert.equal(timers.size, 0)
    assert.equal(listeners.size, 0)
    for (const { url, path, init, body } of requests) {
      const targetUpdate = url === targetCheck || url === targetInstall
      if (!targetUpdate && url !== contextUrl) assert.match(url, /^\/api\/cross-device\/web\/(?:status|settings|diagnostics|latency|open|revoke|update\/(?:check|install)|google\/start)$/)
      if (targetUpdate) assert.equal(init.method, 'POST')
      assert.equal(init.headers['x-cross-device'], '1')
      assert.equal(init.mode, 'same-origin')
      assert.equal(init.credentials, 'same-origin')
      assert.equal(init.redirect, 'error')
      assert.equal(init.cache, 'no-store')
      assert.equal(init.referrerPolicy, targetUpdate || [googleStart, '/web/revoke', '/web/settings', '/web/diagnostics', '/web/latency', '/web/update/install'].includes(path) ? 'origin' : undefined)
      assert.equal(init.headers.authorization, undefined)
      if (init.method === 'POST') {
        assert.equal(init.headers['content-type'], 'application/json')
        assert.equal(typeof body, 'object')
        assert.equal(Object.hasOwn(body, 'hub_token'), false)
      } else assert.equal(init.method, 'GET')
    }
  })
  return {
    render, unmount, requests, writes: () => writes,
    showPanel(value) { panelVisible = value; intersect?.([{ isIntersecting: value }]) },
    visible(value) { window.document.hidden = !value; listeners.get('visibilitychange')?.() },
    tick: () => { for (const callback of timers) callback() },
    focus: () => listeners.get('focus')?.(),
    settle: async () => { await new Promise(setImmediate); return render() },
  }
}

const text = (node) => node?.type === 'style' ? '' : node && typeof node === 'object' ? node.children.map(text).join('') : typeof node === 'string' ? node : ''
const nodes = (tree, type) => tree && typeof tree === 'object' ? [...(tree.type === type ? [tree] : []), ...tree.children.flatMap((child) => nodes(child, type))] : []
const navigationLinks = tree => nodes(tree, 'a').filter(link => link.props.href !== '/api/relay/panel')
const button = (tree, label) => nodes(tree, 'button').find((node) => text(node) === label || node.props['aria-label'] === label)
const open = (tree) => button(tree, '在新标签页打开 远程设备 的 DSH Web')
const google = (tree) => button(tree, '使用 Google 登录')
const input = (tree, label) => nodes(tree, 'label').find((node) => node.children[0] === label)?.children.find((node) => node?.type === 'input')
const change = (tree, label, value) => input(tree, label).props.onChange({ target: { value } })
const control = (tree) => input(tree, '允许远程控制本机')
function popup() {
  const destinations = []
  const tab = {
    opener: {}, closed: false, close() { this.closed = true },
    location: { replace(href) { assert.equal(tab.opener, null); destinations.push(href) } },
  }
  return { tab, destinations }
}

test('remote panel follows the live route and explains when an older target cannot report versions', async t => {
  let reply = { view: 'remote', route: 'lan' }
  const panel = mount(t, ({ url }) => { assert.equal(url, contextUrl); return reply }, { origin: new URL(entry).origin })
  panel.render()
  let tree = await panel.settle()
  assert.match(text(tree), /正在远程控制这台 Mac.*局域网直连/)
  assert.match(text(tree), /受控 Mac 未提供插件版本/)
  assert.doesNotMatch(text(tree), /Google|撤销设备|高级设置|404/)
  assert.equal(nodes(tree, 'button').length, 0)
  assert.equal(nodes(tree, 'iframe').length, 0)
  for (const [route, label] of [['frp', 'FRP 中转'], ['hub', 'Hub 中继'], ['lan', '局域网直连'], ['ipv6', 'IPv6 直连'],
    ['xtcp', 'FRP XTCP'], ['tailcat', 'Tailcat'], ['webrtc', 'WebRTC'], ['iroh', 'iroh QUIC'], ['untrusted text', '暂时无法确认']]) {
    reply = { view: 'remote', route }
    panel.focus()
    tree = await panel.settle()
    assert.ok(text(tree).includes('当前连接线路：' + label))
    assert.ok(!text(tree).includes('untrusted text'))
  }
  reply = { http: 502 }
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /暂时无法确认.*重新获取线路/)
  reply = { view: 'remote', route: 'lan' }
  button(tree, '重新获取线路').props.onClick()
  assert.match(text(await panel.settle()), /当前连接线路：局域网直连/)
  for (const legacyReply of [{ http: 404 }, { view: 'local' }]) {
    reply = legacyReply
    panel.tick()
    tree = await panel.settle()
    assert.match(text(tree), /受控 Mac 未提供插件版本/)
    assert.equal(nodes(tree, 'button').length, 0)
  }
})

test('recognizes browser portal sessions and preserves real local status errors', async t => {
  const portalPanel = mount(t, () => ({ view: 'remote', route: 'portal' }), { origin: 'https://' + 'a'.repeat(32) + '.example.test' })
  portalPanel.render()
  assert.match(text(await portalPanel.settle()), /Hub 中继（浏览器门户）/)
  const local = mount(t, () => ({ http: 404 }))
  local.render()
  assert.match(text(await local.settle()), /读取跨设备状态失败.*HTTP 404/)
  assert.deepEqual(local.requests.map(r => r.path), ['/web/status'])
})

test('shows only same-account Web presence and handles polling, focus, and retry', async (t) => {
  const initial = deferred()
  let next = initial.promise
  const panel = mount(t, () => next)
  assert.match(text(panel.render()), /正在加载跨设备状态/)
  initial.resolve(status({
    email: 'hidden-account@example.test', google_sub: 'hidden-google-subject', access_token: 'hidden-token',
    devices: [
      { ...peer, sessions: [{ title: 'hidden-session' }], email: 'hidden-peer@example.test', web_url: 'https://hidden-peer.example.test' },
      { ...peer, device_id: 'off', device_name: '离线设备', status: 'offline' },
      { ...peer, device_id: 'off-web', device_name: '未开设备', web_enabled: false },
      { device_name: 'hidden-malformed', device_id: 'bad', status: 'surprise', web_enabled: true },
    ],
  }))
  let tree = await panel.settle()
  assert.doesNotMatch(JSON.stringify(tree), /hidden-/)
  assert.match(text(tree), /2 \/ 3 在线/)
  assert.deepEqual(nodes(tree, 'li').map(text), ['远程设备在线打开 Web', '离线设备离线打开 Web', '未开设备在线远程连接未就绪打开 Web'])
  assert.equal(nodes(tree, 'select').length, 0)
  assert.equal(button(tree, '撤销设备'), undefined)
  assert.deepEqual(nodes(tree, 'li').map((row) => button(row, '打开 Web').props.disabled), [false, true, true])
  for (const row of nodes(tree, 'li').slice(1)) button(row, '打开 Web').props.onClick()
  assert.deepEqual(panel.requests.map((req) => req.path), ['/web/status'])
  next = { http: 502, data: { error: { code: 'hub_error' } } }
  panel.tick()
  panel.focus() // no duplicate while the poll is in flight
  tree = await panel.settle()
  assert.equal(panel.requests.length, 2)
  assert.match(text(tree), /读取跨设备状态失败.*无法连接中继/)
  assert.equal(nodes(tree, 'li').length, 0)
  next = status({ web_error: 'relay_unavailable' })
  button(tree, '重试').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /读取跨设备状态失败.*无法连接远程控制中继/)
  assert.equal(nodes(tree, 'li').length, 0)
  next = status({ login_provider: 'legacy' }) // even unexpected peer data stays hidden
  panel.focus()
  tree = await panel.settle()
  assert.ok(google(tree))
  assert.doesNotMatch(text(tree), /已通过 Google 登录|同账号设备|已配对/)
  assert.equal(nodes(tree, 'li').length, 0)
  button(tree, '刷新').props.onClick()
  await panel.settle()
  assert.equal(panel.requests.length, 5)
})

test('reserves an isolated blank tab synchronously and serializes the click', async (t) => {
  const { tab, destinations } = popup()
  const opening = deferred()
  let reservations = 0
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return status()
    assert.equal(path, '/web/open')
    assert.deepEqual(body, { device_id: 'peer' })
    assert.equal(tab.opener, null)
    return opening.promise
  }, { open(url, target) { assert.equal(url, 'about:blank'); assert.equal(target, '_blank'); reservations++; return tab } })
  panel.render()
  const action = open(await panel.settle()).props.onClick
  action()
  action()
  assert.equal(reservations, 1)
  assert.equal(panel.requests.filter((req) => req.path === '/web/open').length, 1)
  assert.equal(open(panel.render()).props.disabled, true)
  opening.resolve({ entry_url: entry })
  await panel.settle()
  assert.deepEqual(destinations, [entry])
  panel.unmount()
  assert.equal(tab.closed, false)
})

test('rejects unsafe entry URLs and closes pending tabs on error or unmount', async (t) => {
  for (const invalid of [
    undefined, { url: entry },
    entry.replace('http:', 'https:'), entry.replace('http:', 'HTTP:'), localOrigin + '/dsh-relay-enter#' + entrySecret,
    entry.replace(entryHost, '127.0.0.1'), entry.replace(entryHost, entryHost + '.'), entry.replace(entryHost, '2130706433'),
    entry.replace(entryHost, 'localhost'), entry.replace(entryHost, '[::1]'),
    entry.replace(entryHost, entryHost + '@example.test'), entry.replace(entryHost, 'u:password@' + entryHost),
    entry.replace(':59182', ''), entry.replace(':59182', ':80'), entry.replace(':59182', ':0'),
    entry.replace(':59182', ':059182'), entry.replace(':59182', ':65536'),
    entryRoot + '?secret=' + entrySecret + '#' + entrySecret, entryRoot + '?#' + entrySecret,
    entryRoot, entry + '/', entry + '=', entry + 'A', entry.slice(0, -1), entry.replace('#m', '#%6d'),
    ' ' + entry, entry + '\n', entry.replace('/dsh-relay-enter', '/a/../dsh-relay-enter'), entry.replace('/dsh-relay-enter', '/%64sh-relay-enter'),
    entry.replace('dsh-relay-enter', 'dsh-bridge-enter'),
  ]) {
    const { tab, destinations } = popup()
    const panel = mount(t, ({ path }) => path === '/web/status' ? status() : { entry_url: invalid }, { open: () => tab })
    panel.render()
    open(await panel.settle()).props.onClick()
    const tree = await panel.settle()
    assert.match(text(tree), /远端入口无效/)
    assert.doesNotMatch(JSON.stringify(tree), /mock-relay-secret|password|secret=/)
    assert.equal(tab.closed, true, String(invalid))
    assert.deepEqual(destinations, [])
    panel.unmount()
  }
  const { tab, destinations } = popup()
  const opening = deferred()
  const panel = mount(t, ({ path }) => path === '/web/status' ? status() : opening.promise, { open: () => tab })
  panel.render()
  open(await panel.settle()).props.onClick()
  const writes = panel.writes()
  panel.unmount()
  assert.equal(tab.closed, true)
  assert.equal(panel.requests.at(-1).init.signal.aborted, true)
  opening.resolve({ entry_url: entry })
  await new Promise(setImmediate)
  assert.deepEqual(destinations, [])
  assert.equal(panel.writes(), writes)
})

test('uses a second explicit click with noopener and no secret in rendered content if blocked', async (t) => {
  const calls = []
  const panel = mount(t, ({ path }) => path === '/web/status' ? status() : { entry_url: entry }, {
    open(...args) { calls.push(args); return null },
  })
  panel.render()
  open(await panel.settle()).props.onClick()
  const tree = await panel.settle()
  assert.equal(navigationLinks(tree).length, 0)
  assert.doesNotMatch(JSON.stringify(tree), /mock-relay-secret|dsh-relay-enter/)
  const label = '在新标签页继续打开 远程设备 的 DSH Web'
  button(tree, label).props.onClick()
  assert.deepEqual(calls, [['about:blank', '_blank'], [entry, '_blank', 'noopener,noreferrer']])
  assert.equal(button(panel.render(), label), undefined)
})

test('Google login reserves an isolated tab on click and confirms via local status', async (t) => {
  let current = signedOut()
  const { tab, destinations } = popup()
  const opening = deferred()
  let reservations = 0
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return current
    assert.equal(path, googleStart)
    assert.deepEqual(body, { hub_url: current.hub_url })
    assert.equal(tab.opener, null)
    return opening.promise
  }, { open(url, target) { assert.equal(url, 'about:blank'); assert.equal(target, '_blank'); reservations++; return tab } })
  panel.render()
  let tree = await panel.settle()
  const [primary] = nodes(tree, 'section')
  assert.match(text(primary), /自动同步同账号的设备和连接设置/)
  assert.equal(input(primary, hubLabel), undefined)
  assert.equal(google(primary).props.disabled, false)
  assert.equal(nodes(tree, 'iframe').length, 0)
  assert.equal(button(tree, '生成 AI-HUB 配对码'), undefined)
  assert.deepEqual(panel.requests.map((req) => req.path), ['/web/status'])
  const click = google(primary).props.onClick
  click()
  click()
  assert.equal(reservations, 1)
  assert.equal(panel.requests.filter((req) => req.path === googleStart).length, 1)
  assert.equal(google(panel.render()).props.disabled, true)
  opening.resolve({ authorization_url: googleAuthorization })
  tree = await panel.settle()
  assert.deepEqual(destinations, [googleAuthorization])
  assert.match(text(tree), /在新标签页完成 Google 登录/)
  assert.doesNotMatch(text(tree), /已通过 Google 登录|opaque-oauth-state/)
  current = status({ login_provider: 'google' })
  panel.focus()
  tree = await panel.settle()
  assert.match(text(tree), /已通过 Google 登录/)
  assert.equal(google(tree), undefined)
  assert.equal(nodes(tree, 'li').length, 1)
  assert.deepEqual(panel.requests.map((req) => req.path), ['/web/status', googleStart, '/web/status', '/web/status'])
  panel.unmount()
  assert.equal(tab.closed, false)
})

test('binds a joined legacy identity to Google only at its configured Hub', async (t) => {
  let current = signedOut({ hub_url: '' })
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return current
    assert.equal(path, googleStart)
    assert.deepEqual(body, { hub_url: 'https://fixed-hub.example/' })
    return { authorization_url: googleAuthorization }
  })
  panel.render()
  change(await panel.settle(), hubLabel, 'https://unjoined-draft.example/')
  current = status({ hub_url: 'https://fixed-hub.example/', login_provider: 'legacy', remote_control_enabled: true, control_ready: true })
  panel.tick()
  const tree = await panel.settle()
  assert.equal(input(tree, hubLabel), undefined)
  assert.match(text(tree), /将现有 Web 身份关联到 Google 账号/)
  assert.doesNotMatch(text(tree), /已通过 Google 登录|已配对|Web 邀请码|本机 DSH Web HTTPS 地址/)
  assert.equal(nodes(tree, 'li').length, 0)
  assert.equal(control(tree), undefined)
  google(tree).props.onClick()
  await panel.settle()
  assert.deepEqual(panel.requests.filter((req) => req.init.method === 'POST').map((req) => req.path), [googleStart])
})

test('blocked Google popup offers a validated isolated link and removes it on Hub edit or sign-in', async (t) => {
  let current = signedOut({ hub_url: '' })
  const panel = mount(t, ({ path }) => path === '/web/status' ? current : { authorization_url: googleAuthorization })
  panel.render()
  change(await panel.settle(), hubLabel, 'https://hub.example/')
  google(panel.render()).props.onClick()
  let tree = await panel.settle()
  const [link] = navigationLinks(tree)
  assert.equal(link.props.href, googleAuthorization)
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noopener noreferrer')
  change(tree, hubLabel, 'https://different.example')
  tree = panel.render()
  assert.equal(navigationLinks(tree).length, 0)
  change(tree, hubLabel, 'https://hub.example/')
  tree = panel.render()
  assert.equal(navigationLinks(tree).length, 0)
  google(tree).props.onClick()
  assert.equal(navigationLinks(await panel.settle()).length, 1)
  current = status()
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /已通过 Google 登录/)
  assert.equal(navigationLinks(tree).length, 0)
})

test('Google sign-in fails closed on noncanonical authorization URLs', async (t) => {
  for (const invalid of [
    undefined, { url: googleAuthorization }, googleEndpoint, googleEndpoint + '?', googleAuthorization + '#', googleAuthorization + '#fragment',
    googleAuthorization.replace('https:', 'http:'), googleAuthorization.replace('accounts.google.com', 'accounts.google.com.attacker.example'),
    googleAuthorization.replace('accounts.google.com', 'accounts.google.com@attacker.example'),
    googleAuthorization.replace('accounts.google.com', 'user:password@accounts.google.com'),
    googleAuthorization.replace('accounts.google.com', '@accounts.google.com'),
    googleAuthorization.replace('accounts.google.com', 'accounts.google.com:443'),
    googleAuthorization.replace('accounts.google.com', 'accounts.google.com:444'),
    googleAuthorization.replace('/v2/auth', '/v2/a/../auth'), googleAuthorization.replace('/v2/auth', '/v2/%61uth'),
    googleAuthorization.replace('/v2/auth', '/v2/auth/'), googleAuthorization + '\\invalid', ' ' + googleAuthorization,
  ]) {
    const { tab, destinations } = popup()
    const panel = mount(t, ({ path }) => path === '/web/status' ? signedOut() : { authorization_url: invalid }, { open: () => tab })
    panel.render()
    google(await panel.settle()).props.onClick()
    const tree = await panel.settle()
    assert.match(text(tree), /Google 登录链接无效/)
    assert.equal(tab.closed, true, String(invalid))
    assert.deepEqual(destinations, [])
    assert.equal(navigationLinks(tree).length, 0)
    panel.unmount()
  }
  const panel = mount(t, ({ path }) => path === '/web/status' ? signedOut() : { authorization_url: entry })
  panel.render()
  google(await panel.settle()).props.onClick()
  assert.equal(navigationLinks(await panel.settle()).length, 0)
})

test('accepts a Hub root only when unconfigured and offers no Web invite fallback', async (t) => {
  let reservations = 0
  const { tab } = popup()
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return signedOut({ hub_url: '' })
    assert.equal(path, googleStart)
    assert.deepEqual(body, { hub_url: 'http://127.0.0.1:3081/' })
    return { http: 404, data: { error: { code: 'not_found' } } }
  }, { open: () => { reservations++; return tab } })
  panel.render()
  let tree = await panel.settle()
  assert.equal(input(tree, hubLabel).props.value, '')
  assert.equal(google(tree).props.disabled, true)
  for (const invalid of ['http://public-hub.example', 'https://hub.example/prefix', 'https://hub.example/?token=unsafe']) {
    change(tree, hubLabel, invalid)
    tree = panel.render()
    assert.equal(google(tree).props.disabled, true)
    google(tree).props.onClick()
  }
  assert.equal(reservations, 0)
  change(tree, hubLabel, 'http://127.0.0.1:3081/')
  google(panel.render()).props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /中继不支持 Google 登录或尚未配置.*联系中继管理员/)
  assert.equal(tab.closed, true)
  assert.doesNotMatch(text(tree), /Web 邀请码|启用本机 Web 身份|本机 DSH Web HTTPS 地址/)
  assert.equal(nodes(tree, 'details').length, 0)
  assert.deepEqual(panel.requests.map((req) => req.path), ['/web/status', googleStart, '/web/status'])
})

test('maps Google errors without reflecting server text', async (t) => {
  for (const [http, code, copy] of [
    [503, 'google_not_configured', /尚未配置/], [400, 'invalid_return_origin', /无法接收 Google 登录回调/],
    [409, 'google_account_mismatch', /已关联其他 Google 账号/], [409, 'web_hub_mismatch', /现有 Web 身份所在的中继/],
    [429, 'google_flow_limit', /Google 登录请求过多/],
    [502, 'unexpected-server-secret', /操作失败（HTTP 502）/],
  ]) {
    const panel = mount(t, ({ path }) => path === '/web/status' ? signedOut() : { http, data: { error: { code, message: 'server-secret' } } })
    panel.render()
    google(await panel.settle()).props.onClick()
    const tree = await panel.settle()
    assert.match(text(nodes(tree, 'p').find((p) => p.props.role === 'alert')), copy)
    assert.doesNotMatch(text(tree), /server-secret/)
    assert.equal(navigationLinks(tree).length, 0)
    assert.equal(google(tree).props.disabled, false)
    panel.unmount()
  }
})

test('explains unavailable targets and relay failures without echoing server data', async (t) => {
  for (const [code, copy] of [
    ['target_unavailable', /对方设备当前不可访问/],
    ['device_not_found', /找不到此设备/],
    ['web_not_enabled', /对方设备的远程连接尚未就绪/],
    ['relay_not_ready', /中继尚未就绪/],
    ['relay_unavailable', /无法连接远程控制中继/],
    ['relay_certificate_error', /无法验证中继的安全凭证/],
    ['google_binding_required', /请先使用 Google 登录/],
    ['hidden-error-code', /操作失败（HTTP 409）/],
  ]) {
    const { tab, destinations } = popup()
    const panel = mount(t, ({ path }) => path === '/web/status' ? status() : {
      http: 409, data: { error: { code, message: entry } },
    }, { open: () => tab })
    panel.render()
    open(await panel.settle()).props.onClick()
    const tree = await panel.settle()
    assert.match(text(tree), copy)
    assert.doesNotMatch(JSON.stringify(tree), /mock-relay-secret|hidden-error-code/)
    assert.deepEqual(destinations, [])
    assert.equal(tab.closed, true)
    panel.unmount()
  }
})

test('enrolled Mac keeps Web access visible and requires confirmation inside more actions for revocation', async t => {
  let revoked = false, confirmed = false
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/revoke') {
      assert.deepEqual(body, { device_id: peer.device_id })
      revoked = true
      return { ok: true }
    }
    return status({ devices: revoked ? [] : [{ ...peer, paired: true, account_device: true, enrolled_at: Date.now() }] })
  }, { confirm: message => {
    assert.match(message, /远程设备.*断开它的所有连接/)
    return confirmed
  } })
  panel.render()
  const tree = await panel.settle()
  const [row] = nodes(tree, 'li')
  assert.equal(open(tree).props.disabled, false)
  assert.match(text(row), /新加入的设备/)
  assert.equal(button(row, '导入配对卡'), undefined)
  const [more] = nodes(row, 'details')
  assert.equal(nodes(more, 'summary')[0].props['aria-label'], '远程设备 的更多操作')
  assert.equal(open(more), undefined)
  let focused = false
  const details = { open: true, querySelector: () => ({ focus() { focused = true } }) }
  const revoke = () => button(more, '撤销设备').props.onClick({ currentTarget: { closest: () => details } })
  revoke()
  assert.equal(details.open, false)
  assert.equal(focused, true)
  assert.deepEqual(panel.requests.map(req => req.path), ['/web/status'])
  confirmed = true
  details.open = true
  revoke()
  const empty = await panel.settle()
  assert.equal(nodes(empty, 'li').length, 0)
  assert.match(text(empty), /尚未发现同账号的其他设备/)
})

test('device and remote route panels suspend reads in the background and catch up once on return', async t => {
  for (const origin of [localOrigin, new URL(entry).origin]) {
    const panel = mount(t, () => origin === localOrigin ? status() : { view: 'remote', route: 'frp' }, { origin })
    panel.visible(false)
    panel.render()
    panel.tick()
    assert.equal(panel.requests.length, 0)
    panel.visible(true)
    panel.focus()
    await panel.settle()
    assert.equal(panel.requests.length, 1)
    panel.visible(false)
    panel.tick()
    panel.focus()
    assert.equal(panel.requests.length, 1)
    panel.visible(true)
    await panel.settle()
    assert.equal(panel.requests.length, 2)
  }
})

test('a mounted panel hidden by the host resumes on expansion', async t => {
  const panel = mount(t, () => status(), { collapsed: true })
  panel.render()
  panel.tick()
  assert.equal(panel.requests.length, 0)
  panel.showPanel(true)
  await panel.settle()
  assert.equal(panel.requests.length, 1)
  panel.showPanel(false)
  panel.tick()
  assert.equal(panel.requests.length, 1)
  panel.showPanel(true)
  await panel.settle()
  assert.equal(panel.requests.length, 2)
})

test('an upgraded client waits for the local runtime before requesting diagnostics or offering paths', async t => {
  const plugin_update = { current: '0.4.9', installed: '0.5.3' }
  const panel = mount(t, ({ path }) => {
    if (path === '/web/status') return status({ plugin_update, connection_settings: { route: 'auto', revision: 1 } })
    assert.equal(path, '/web/diagnostics')
    return { opened: 0, failed: 0, fallback: 0, recent: [] }
  }, { origin: 'http://127.0.0.1:3080' })
  panel.render()
  let tree = await panel.settle()
  assert.match(text(tree), /已安装 0\.5\.3，本机仍在运行 0\.4\.9。请重启 DSH Web/)
  assert.doesNotMatch(text(tree), /刷新诊断|本机首选线路|最低延迟|HTTP 404/)
  assert.equal(panel.requests.length, 1)
  plugin_update.current = '0.5.3'
  panel.focus()
  tree = await panel.settle()
  assert.doesNotMatch(text(tree), /请重启 DSH/)
  const rows = nodes(tree, 'label').filter(row => row.props.className?.includes('route-option'))
  assert.deepEqual(rows.map(row => nodes(row, 'select')[0].props['aria-label']), ['同账号连接方式', '本机首选线路'])
  button(tree, '连接诊断（近 24 小时）').props.onClick()
  assert.match(text(await panel.settle()), /近 24 小时没有上报记录/)
})

test('a missing local diagnostic route explains restart and permits a successful retry', async t => {
  let missing = true
  const panel = mount(t, ({ path }) => {
    if (path === '/web/status') return status()
    return missing ? { http: 404 } : { opened: 1, failed: 0, fallback: 0, recent: [] }
  }, { origin: 'http://localhost:3080' })
  panel.render()
  button(await panel.settle(), '连接诊断（近 24 小时）').props.onClick()
  const tree = await panel.settle()
  assert.match(text(tree), /本机诊断接口未加载。请重启 DSH Web/)
  const diagnostics = nodes(tree, 'section').find(section => section.props['aria-label'] === '连接诊断')
  assert.doesNotMatch(text(diagnostics), /HTTP 404|升级 Hub/)
  missing = false
  button(tree, '刷新诊断').props.onClick()
  assert.match(text(await panel.settle()), /连接成功 1 次/)
})

test('local connection diagnostics load only on demand and expose distinct event and view counts', async t => {
  const label = '连接诊断（近 24 小时）'
  const nonLocal = mount(t, () => status())
  nonLocal.render()
  assert.equal(button(await nonLocal.settle(), label), undefined)
  let reply = { opened: 3, failed: 1, fallback: 2, recent: [{
    event: 'route.failed', route: 'xtcp', reason: 'timeout', connection_id: 'a'.repeat(24), elapsed_ms: 100,
  }, { event: 'route.skipped', route: 'webrtc', reason: 'helper_missing' }] }
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return status()
    assert.equal(path, '/web/diagnostics')
    assert.deepEqual(body, {})
    return reply
  }, { origin: 'http://127.0.0.1:3080' })
  panel.render()
  let tree = await panel.settle()
  assert.equal(button(tree, label).props['aria-expanded'], false)
  assert.equal(panel.requests.length, 1)
  button(tree, label).props.onClick()
  tree = await panel.settle()
  assert.equal(button(tree, label).props['aria-expanded'], true)
  assert.match(text(tree), /连接成功 3 次.*连接失败 1 次.*回退到中转 2 次/)
  assert.match(text(tree), /尝试线路失败.*FRP XTCP.*连接超时.*100 ms.*日志编号 a{24}.*跳过线路.*WebRTC.*网络组件未就绪/)
  panel.tick()
  await panel.settle()
  assert.equal(panel.requests.filter(row => row.path === '/web/diagnostics').length, 1)
  reply = { http: 404, data: { error: { code: 'diagnostics_unsupported' } } }
  button(tree, '刷新诊断').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /请先升级 Hub/)
  const delayed = deferred()
  reply = delayed.promise
  button(tree, '刷新诊断').props.onClick()
  button(panel.render(), label).props.onClick()
  assert.ok(panel.requests.at(-1).init.signal.aborted)
  delayed.resolve({ opened: 2, failed: 0, fallback: 0, recent: [] })
  tree = await panel.settle()
  assert.equal(button(tree, label).props['aria-expanded'], false)
  assert.doesNotMatch(text(tree), /刷新诊断|连接成功 2 次/)
})

test('a device preview measures via Hub without opening a view or blocking Open Web', async t => {
  const result = deferred()
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return status({ devices: [{ ...peer, can_ping: true }] })
    assert.equal(path, '/web/latency')
    assert.deepEqual(body, { device_id: 'peer' })
    return result.promise
  }, { origin: 'http://localhost:3080' })
  panel.render()
  const first = await panel.settle()
  assert.match(text(first), /测量中…/)
  assert.equal(open(first).props.disabled, false)
  result.resolve({ hub_rtt_ms: 78 })
  assert.match(text(await panel.settle()), /78 ms经 Hub/)
  assert.deepEqual(panel.requests.map(r => r.path), ['/web/status', '/web/latency'])
})

test('connected devices use the actual RTT and per-view byte counts, not the preflight', async t => {
  const panel = mount(t, () => status({ devices: [{ ...peer, can_ping: true, hub_rtt_ms: 94, route: 'iroh',
    diagnostics: { last_route: 'iroh', elapsed_ms: 200, rtt_ms: 16, upload_bytes: 721, download_bytes: 1250000 } }] }),
  { origin: 'http://localhost:3080' })
  panel.render()
  const tree = await panel.settle()
  assert.match(text(tree), /16 msiroh QUIC.*本次连接上传 721 B下载 1.3 MB/)
  assert.doesNotMatch(text(tree), /94 ms/)
  assert.equal(panel.requests.length, 1)
})

test('a missing preview result never shows zero or disables the device', async t => {
  const panel = mount(t, () => status({ devices: [{ ...peer, can_ping: true, hub_rtt_ms: null }] }),
    { origin: 'http://localhost:3080' })
  panel.render()
  const tree = await panel.settle()
  assert.match(text(tree), /暂无数据/)
  assert.doesNotMatch(text(tree), /0 ms/)
  assert.equal(open(tree).props.disabled, false)
  assert.equal(panel.requests.length, 1)
})

test('24-hour totals come from the Hub even if the list contains only one traffic sample', async t => {
  const panel = mount(t, ({ path }) => path === '/web/status' ? status() : {
    opened: 3, failed: 2, fallback: 1, traffic: { upload_bytes: 2000000, download_bytes: 8000000 },
    recent: [{ event: 'route.traffic', route: 'hub', upload_bytes: 100, download_bytes: 3000 }],
  }, { origin: 'http://localhost:3080' })
  panel.render()
  button(await panel.settle(), '连接诊断（近 24 小时）').props.onClick()
  const tree = await panel.settle()
  assert.match(text(tree), /已上报总流量10 MB上传2 MB下载8 MB/)
  assert.match(text(tree), /连接流量 · Hub 中继.*上传 100 B下载 3 KB/)
})

test('device summaries distinguish measured round-trip latency from connection setup time', async t => {
  const panel = mount(t, () => status({ devices: [
    { ...peer, route: 'lan', diagnostics: { last_route: 'lan', rtt_ms: 0, elapsed_ms: 340, connection_id: 'a'.repeat(24) } },
    { ...peer, device_id: 'other', diagnostics: { last_route: 'hub', elapsed_ms: 126 } },
  ] }))
  panel.render()
  const [direct, legacy] = nodes(await panel.settle(), 'li')
  assert.match(text(direct), /最近连接 局域网直连 · 往返延迟 0 ms · 建连耗时 340 ms/)
  assert.match(text(legacy), /最近连接 Hub · 建连耗时 126 ms/)
  assert.doesNotMatch(text(legacy), /往返延迟|undefined/)
})

test('the account route changes through settings and the old local controls are gone', async t => {
  let settings = { route: 'auto', revision: 0 }
  const routeSelect = tree => nodes(tree, 'select').find(s => s.props['aria-label'] === '同账号连接方式')
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return status({ connection_settings: settings })
    assert.equal(path, '/web/settings')
    assert.deepEqual(body, { route: 'hub', revision: 0 })
    settings = { route: 'hub', revision: 1 }
    return { ok: true }
  })
  panel.render()
  let tree = await panel.settle()
  const preferred = tree => nodes(tree, 'select').find(s => s.props['aria-label'] === '本机首选线路')
  assert.ok(preferred(tree))
  assert.match(text(tree), /自动选择（最低延迟）.*每 10 分钟复测.*网络不稳时立即复测.*间隔始终超过 1 分钟/)
  preferred(tree).props.onChange({ target: { value: 'tailcat' } })
  assert.equal(preferred(panel.render()).props.value, 'tailcat')
  assert.doesNotMatch(text(panel.render()), /每 10 分钟复测/)
  assert.doesNotMatch(text(tree), /本机远程控制|服务器网页访问|配对卡|手动 FRP/)
  routeSelect(tree).props.onChange({ target: { value: 'hub' } })
  tree = await panel.settle()
  assert.equal(routeSelect(tree).props.value, 'hub')
  assert.equal(preferred(tree), undefined)
  assert.doesNotMatch(text(tree), /每 10 分钟复测/)
})

test('a newer plugin prompts before installation, offers a manual link, and can be dismissed and reopened', async t => {
  const update = { current: '0.4.1', available: '0.5.0', tag: 'plugin-v1.0.0', can_install: true, profile: 'web' }
  const panel = mount(t, ({ path, body }) => {
    if (path === '/web/status') return signedOut({ plugin_update: update })
    assert.equal(path, '/web/update/install')
    assert.deepEqual(body, { version: '0.5.0' })
    update.installed = update.available
    update.available = null
    return { ok: true, installed: update.installed }
  }, { origin: 'http://127.0.0.1:3080' })
  panel.render()
  let tree = await panel.settle()
  assert.match(text(nodes(tree, 'dialog')[0]), /0\.4\.1 → 0\.5\.0/)
  assert.ok(nodes(tree, 'a').some(a => a.props.href.endsWith('/releases/download/plugin-v1.0.0/dsh-cross-device-0.5.0.tgz')))
  button(tree, '稍后').props.onClick()
  assert.equal(nodes(panel.render(), 'dialog').length, 0)
  button(panel.render(), '查看更新').props.onClick()
  assert.deepEqual(panel.requests.map(r => r.path), ['/web/status'])
  button(panel.render(), '一键升级').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /已安装 0\.5\.0，请重启 DSH/)
  assert.equal(nodes(tree, 'dialog').length, 0)
})

test('paired update commands run on the controlled Mac and keep its running version until restart', async t => {
  let update = { current: '0.4.1', latest: '0.4.1', available: null, checked: 1, can_install: true }
  let changed = true
  const panel = mount(t, ({ url, body }) => {
    if (url === contextUrl) return { view: 'remote', route: 'frp', plugin_update: update }
    if (url === targetCheck) {
      assert.deepEqual(body, {})
      update = { ...update, latest: '0.5.0', available: '0.5.0', tag: 'plugin-v1.0.0' }
      return update
    }
    assert.equal(url, targetInstall)
    assert.deepEqual(body, { version: '0.5.0' })
    if (changed) return { http: 409, data: { error: { code: 'update_changed' } } }
    update = { ...update, installed: '0.5.0', available: null }
    return { ok: true, installed: '0.5.0' }
  }, { origin: new URL(entry).origin })
  panel.render()
  let tree = await panel.settle()
  assert.match(text(tree), /受控 Mac 的跨设备插件.*当前运行版本：0\.4\.1.*最新发布版本：0\.4\.1/)
  button(tree, '检查更新').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /最新发布版本：0\.5\.0/)
  assert.equal(nodes(tree, 'code').length, 0)
  button(tree, '在受控 Mac 上安装').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /可安装版本已变化/)
  assert.equal(button(tree, '在受控 Mac 上安装'), undefined)
  changed = false
  button(tree, '检查更新').props.onClick()
  tree = await panel.settle()
  button(tree, '在受控 Mac 上安装').props.onClick()
  tree = await panel.settle()
  assert.match(text(tree), /当前运行版本：0\.4\.1.*最新发布版本：0\.5\.0.*已安装 0\.5\.0，请在受控 Mac 上重启 DSH/)
  assert.equal(nodes(tree, 'dialog').length, 0)
  update = { ...update, current: '0.5.0', installed: null }
  panel.tick()
  tree = await panel.settle()
  assert.doesNotMatch(text(tree), /重启 DSH/)
  assert.equal(panel.requests.filter(r => r.url === targetInstall).length, 2)
})

test('version status distinguishes a missing release, a failed check, and a stale target connection', async t => {
  let update = { current: '0.4.1', latest: null, checked: 1, can_install: false }
  const context = () => ({ view: 'remote', route: 'lan', plugin_update: update })
  let offline = false
  const panel = mount(t, ({ url }) => {
    assert.equal(url, contextUrl)
    return offline ? { http: 502 } : context()
  }, { origin: new URL(entry).origin })
  panel.render()
  let tree = await panel.settle()
  assert.match(text(tree), /最新发布版本：暂无插件发布/)
  update = { ...update, failed: true }
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /最新发布版本：暂时无法获取.*检查发布版本失败/)
  update = { ...update, latest: '0.5.0', available: '0.5.0', tag: 'plugin-v1.0.0' }
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /上次查到的发布版本：0\.5\.0/)
  assert.equal(nodes(tree, 'dialog').length, 0)
  update = { ...update, failed: false }
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /受控 Mac 当前不支持一键升级/)
  assert.equal(button(tree, '在受控 Mac 上安装'), undefined)
  update = { ...update, can_install: true }
  panel.tick()
  assert.ok(button(await panel.settle(), '在受控 Mac 上安装'))
  offline = true
  panel.tick()
  tree = await panel.settle()
  assert.match(text(tree), /无法刷新插件状态/)
  assert.equal(button(tree, '检查更新').props.disabled, true)
  assert.equal(button(tree, '在受控 Mac 上安装'), undefined)
})

test('portal and unknown routes cannot mutate the target and local install still needs loopback', async t => {
  const update = { current: '0.4.1', latest: '0.5.0', available: '0.5.0', tag: 'plugin-v1.0.0', can_install: true }
  const portal = 'https://' + 'a'.repeat(32) + '.example.test'
  for (const [origin, route] of [[portal, 'portal'], [portal, 'hub'], [new URL(entry).origin, 'unknown'], [new URL(entry).origin, 'hub']]) {
    const panel = mount(t, ({ url }) => {
      assert.equal(url, contextUrl)
      return { view: 'remote', route, plugin_update: { ...update, read_only: true } }
    }, { origin })
    panel.render()
    const tree = await panel.settle()
    assert.match(text(tree), /受控 Mac 的跨设备插件.*当前运行版本：0\.4\.1.*最新发布版本：0\.5\.0/)
    assert.equal(nodes(tree, 'button').length, 0)
  }
  const local = mount(t, ({ path }) => { assert.equal(path, '/web/status'); return signedOut({ plugin_update: update }) })
  local.render()
  const tree = await local.settle()
  assert.equal(button(tree, '一键升级'), undefined)
  assert.match(text(tree), /在本机回环地址打开 DSH/)
})

test('an online peer without pairing explains why Web cannot open', async t => {
  const panel = mount(t, () => status({ devices: [{ ...peer, paired: false }] }))
  panel.render()
  const tree = await panel.settle()
  assert.equal(open(tree).props.disabled, true)
  assert.match(text(nodes(tree, 'li')[0]), /尚未配对/)
})
