import test from 'node:test'
import assert from 'node:assert/strict'
import { isPrivateVpnAddress, systemVpnInterfaces, systemVpnServices, verifySystemVpnRoute } from '../lib/system-vpn-policy.js'

const ifconfig = [
  'en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
  'en3: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
  'utun2: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1400',
  '    inet6 fe80::1234%utun2 prefixlen 64 scopeid 0xa',
  'ppp0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1400',
  '    inet 10.0.0.100 --> 10.0.0.1 netmask 0xffffffff',
  'utun3: flags=8010<POINTOPOINT,MULTICAST> mtu 1400',
  'utun4: flags=8041<UP,RUNNING,MULTICAST> mtu 1400',
].join('\n')
const header = 'Destination        Gateway            Flags               Netif Expire\n'
const ipv4 = header + 'default 192.168.0.1 UGScg en3\ndefault link#12 UCSIg utun2\n10.0.0.1 link#9 UH ppp0\n'
const ipv6 = header + 'default fe80::%utun2 UGcIg utun2\nfe80::%utun2/64 fe80::1234%utun2 Uc utun2\nff00::/8 ::1 UmCI utun2\n'
const absent = { stdout: '', stderr: 'route: writing to routing socket: not in table\n' }

function setup(overrides = {}) {
  const env = { ifconfig, ipv4, ipv6, ordinary: 'en3', scoped: 'utun2', default4: 'en3', default6: null, ...overrides }
  return {
    platform: 'darwin',
    async run(file, args) {
      let stdout
      switch (file) {
        case '/sbin/ifconfig':
          assert.deepEqual(args, ['-a'])
          stdout = env.ifconfig
          break
        case '/usr/sbin/netstat':
          assert.deepEqual(args.slice(0, 2), ['-rn', '-f'])
          stdout = args[2] === 'inet6' ? env.ipv6 : env.ipv4
          break
        case '/sbin/route': {
          assert.deepEqual(args.slice(0, 2), ['-n', 'get'])
          const dest = args.at(-1)
          const iface = dest === 'default' ? (args.includes('-inet6') ? env.default6 : env.default4) :
            args.includes('-ifscope') ? env.scoped : env.ordinary
          if (iface === null) return absent
          if (iface instanceof Error) throw iface
          stdout = '   interface: ' + iface + '\n       flags: <UP,GATEWAY,DONE,STATIC>\n'
          break
        }
        default:
          assert.fail('Unexpected platform command')
      }
      return { stdout, stderr: '' }
    },
  }
}

test('only live point-to-point system tunnel interfaces are offered', async () => {
  assert.deepEqual(await systemVpnInterfaces(setup()), ['utun2', 'ppp0'])
  assert.deepEqual(await systemVpnInterfaces({ platform: 'linux' }), [])
})

test('connected named services resolve by UUID to their current interface without querying a profile', async () => {
  const provider = '12345678-1234-ABCD-1234-12345ABC6789'
  const ppp = '12345678-1234-ABCD-1234-12345ABC6780'
  const unmapped = '12345678-1234-ABCD-1234-12345ABC6781'
  const ambiguous = '12345678-1234-ABCD-1234-12345ABC6782'
  const disconnected = '12345678-1234-ABCD-1234-12345ABC6783'
  const listed = [
    'Available network connection services in the current set (*=enabled):',
    '* (Disconnected)   ' + disconnected + ' IPSec "Old VPN" [IPSec]',
    '* (Connected)      ' + provider + ' VPN (org.example.test) "示例 VPN"                 [VPN:org.example.test]',
    '* (Connected)      ' + ppp + ' PPP --> L2TP       "Sample L2TP"   [PPP:L2TP]',
    '* (Connected)      ' + unmapped + ' VPN (org.example) "No mapping" [VPN:org.example]',
    '* (Connected)      ' + ambiguous + ' VPN (org.example) "Switching tunnel" [VPN:org.example]',
  ].join('\n')
  const seen = []
  const services = await systemVpnServices({ platform: 'darwin', async run(file, args, input) {
    assert.equal(file, '/usr/sbin/scutil')
    if (args.length) {
      assert.deepEqual(args, ['--nc', 'list'])
      return { stdout: listed }
    }
    const uuid = input.split('/')[3]
    const key = 'State:/Network/Service/' + uuid
    assert.equal(input, 'show ' + key + '/IPv4\nshow ' + key + '/IPv6\nquit\n')
    seen.push(uuid)
    const possible = { [provider]: ['utun7', 'utun7'], [ppp]: ['ppp0'], [unmapped]: [], [ambiguous]: ['utun1', 'utun5'] }
    return { stdout: possible[uuid].map(iface => '<dictionary> {\n  InterfaceName : ' + iface + '\n}').join('\n') }
  } })
  assert.deepEqual(services, [
    { id: provider, name: '示例 VPN', interface: 'utun7' },
    { id: ppp, name: 'Sample L2TP', interface: 'ppp0' },
  ])
  assert.deepEqual(seen, [provider, ppp, unmapped, ambiguous])
  assert.deepEqual(await systemVpnServices({ platform: 'linux' }), [])
})

test('checks private numeric destinations without invoking a resolver', () => {
  for (const ip of ['10.0.0.8', '192.168.2.1', '172.16.1.8', '172.31.2.1', 'FD00::a', 'fc57::2']) assert.ok(isPrivateVpnAddress(ip))
  for (const bad of ['host.test', '127.0.0.1', '172.32.0.2', 'fd00::1%en0', 'fe80::2', '192.168.999.1', undefined]) assert.equal(isPrivateVpnAddress(bad), false)
})

test('strict service lookup distinguishes unavailable discovery from no registered VPNs', async () => {
  const broken = { platform: 'darwin', run: async () => { throw Error('unavailable') } }
  assert.deepEqual(await systemVpnServices(broken), [])
  await assert.rejects(systemVpnServices({ ...broken, strict: true }), /vpn_interface_unavailable/)
  const empty = { platform: 'darwin', strict: true, run: async () => ({ stdout: 'Available network connection services in the current set (*=enabled):\n' }) }
  assert.deepEqual(await systemVpnServices(empty), [])
})

test('accepts interface-scoped routing, an absent IPv6 Internet route, and the tunnel peer host route', async () => {
  await verifySystemVpnRoute('utun2', '10.9.8.7', setup())
  await verifySystemVpnRoute('utun2', 'fd12::1234', setup({ default4: null, default6: 'en3', ordinary: null }))
})

test('retains the original wired or wireless default path independently for each family', async () => {
  const wired = ipv4.replace('UGScg en3', 'UGScg en0')
  await verifySystemVpnRoute('utun2', '10.9.8.7', setup({
    ipv4: wired, ipv6: ipv6 + 'default fe80::1 UGcg en3', default4: 'en0', default6: 'en3', ordinary: 'en0',
  }))
})

test('rejects full and partial routes that would apply to other unbound sockets', async () => {
  for (const override of [
    { ipv4: ipv4 + '0/1 link#12 US utun2\n128/1 link#12 US utun2' },
    { ipv4: ipv4 + '10/8 link#12 US utun2' },
    { ipv4: ipv4 + '10/8 link#12 US tun5' },
    { ipv4: ipv4 + 'default link#12 UGScg utun2' },
    { ipv6: ipv6 + 'fd00::/48 fe80::1 US ppp0' },
    { ipv6: ipv6 + '2000::/3 fe80::1 US utun2' },
    { ordinary: 'utun2' },
    { default4: 'tun1' },
    { default6: 'utun2' },
    { default4: null, default6: null },
  ]) await assert.rejects(verifySystemVpnRoute('utun2', '10.9.8.7', setup(override)), /vpn_route_policy/)
})

test('an opted-in system tunnel may carry private prefixes while public traffic keeps its default route', async () => {
  const verify = overrides => verifySystemVpnRoute('utun2', '10.9.8.7', { ...setup(overrides), allowPrivateRoutes: true })
  for (const destination of ['10.24/23', '172.16/12', '192.168.2', '10.1.2.3', '10/8']) {
    await verify({ ipv4: ipv4 + destination + ' link#12 USc utun2', ordinary: 'utun2' })
  }
  await verify({ ipv6: ipv6 + 'fc00::/7 fe80::1 US utun2' })
  for (const destination of ['10/7', '172.16/11', '192.168/15', '192.167/16', '0/1', '128/1', '10.250/33', '10/8/1']) {
    await assert.rejects(verify({ ipv4: ipv4 + destination + ' link#12 USc utun2' }), /vpn_route_policy/)
  }
  for (const overrides of [
    { ipv4: ipv4 + '10.24/23 link#9 USc ppp0' }, { ordinary: 'ppp0' }, { default4: 'utun2' },
    { default6: 'utun2' }, { ipv6: ipv6 + 'fc00::/6 fe80::1 US utun2' },
    { ipv6: ipv6 + '2000::/3 fe80::1 US utun2' },
  ]) await assert.rejects(verify(overrides), /vpn_route_policy/)
})

test('distinguishes unreadable routing information from an unavailable scoped route', async () => {
  const denied = Object.assign(Error(), { code: 71, stderr: 'route: socket: Operation not permitted' })
  for (const override of [{ default6: denied }, { ipv6: '' }]) {
    await assert.rejects(verifySystemVpnRoute('utun2', '10.9.8.7', setup(override)), /vpn_route_policy/)
  }
  for (const override of [{ scoped: null }, { scoped: 'en3' }, { ifconfig: '' }]) {
    await assert.rejects(verifySystemVpnRoute('utun2', '10.9.8.7', setup(override)), /vpn_interface_unavailable/)
  }
  await assert.rejects(verifySystemVpnRoute('en3', '10.9.8.7', setup()), /vpn_interface_unavailable/)
})
