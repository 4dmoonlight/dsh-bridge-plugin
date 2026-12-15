import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createPluginUpdater } from '../lib/plugin-update.js'

const body = Buffer.from('synthetic tarball')
const manifest = { tag: 'plugin-v1.4.0', version: '9.10.0', size: body.length, sha256: createHash('sha256').update(body).digest('hex') }

async function webProfile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-plugin-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pkg = join(dir, 'node_modules', 'dsh-cross-device')
  await mkdir(pkg, { recursive: true })
  const put = (version, name = 'dsh-cross-device') => writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version }))
  return { pkg, put, profile: { name: 'web', dir, installAnchor: join(dir, 'package.json') } }
}

test('checks the promoted release once and only notifies for a newer stable plugin', async () => {
  let reply = manifest, calls = 0, time = 1
  const notices = []
  const updater = createPluginUpdater({ now: () => time, notify: v => notices.push(v), async fetcher(url) {
    assert.equal(url, 'https://github.com/4dmoonlight/dsh-bridge-plugin/releases/latest/download/dsh-cross-device-update.json')
    calls++
    return reply ? Response.json(reply) : new Response(null, { status: 404 })
  } })
  assert.equal(updater.snapshot().latest, null)
  await Promise.all([updater.check(true), updater.check()])
  await updater.check()
  assert.equal(calls, 1)
  assert.deepEqual(notices, ['9.10.0'])
  assert.equal(updater.snapshot().available, '9.10.0')
  assert.equal(updater.snapshot().latest, '9.10.0')
  time += 16000
  await updater.check(true)
  assert.deepEqual(notices, ['9.10.0'])
  for (const version of [updater.snapshot().current, '0.0.0', null]) {
    reply = version && { ...manifest, version }
    time += 16000
    await updater.check(true)
    assert.equal(updater.snapshot().latest, version)
    assert.equal(updater.snapshot().available, null)
    assert.equal(updater.snapshot().failed, false)
  }
  reply = { ...manifest, tag: 'plugin-v1.0.0/other' }
  time += 16000
  await updater.check(true)
  assert.equal(updater.snapshot().failed, true)
  assert.deepEqual(notices, ['9.10.0'])
})

test('a failed refresh clears the cached release until the official manifest can be confirmed', async () => {
  let reply, time = 1
  const updater = createPluginUpdater({ now: () => time, fetcher: () => reply() })
  for (const fail of [
    () => { throw new Error('offline') },
    () => new Response(null, { status: 503 }),
    () => Response.json({ ...manifest, sha256: [manifest.sha256] }),
  ]) {
    reply = () => Response.json(manifest)
    await updater.check(true)
    assert.equal(updater.snapshot().latest, manifest.version)
    assert.equal(updater.snapshot().failed, false)
    reply = fail
    time += 16000
    await updater.check(true)
    assert.equal(updater.snapshot().failed, true)
    assert.equal(updater.snapshot().latest, null)
    assert.equal(updater.snapshot().available, null)
    await assert.rejects(updater.upgrade(manifest.version), /update_changed/)
    time += 16000
  }
})

test('an install waits for a pending check and rejects the version from an older snapshot', async () => {
  let reply = Response.json(manifest), time = 1
  const updater = createPluginUpdater({ now: () => time, fetcher: () => reply })
  await updater.check()
  let finishCheck
  reply = new Promise(resolve => { finishCheck = resolve })
  time += 16000
  const checking = updater.check(true)
  const previous = updater.upgrade(manifest.version)
  finishCheck(Response.json({ ...manifest, version: '9.11.0' }))
  await checking
  assert.equal(updater.snapshot().latest, '9.11.0')
  await assert.rejects(previous, /update_changed/)
})

test('installs only the displayed release after verifying its bytes and the installed version', async t => {
  const { profile, put } = await webProfile(t)
  await put('0.3.0')
  let fileBody = Buffer.alloc(body.length), installs = 0
  const updater = createPluginUpdater({ profile, async fetcher(url) {
    if (url.endsWith('.json')) return Response.json(manifest)
    assert.equal(url, 'https://github.com/4dmoonlight/dsh-bridge-plugin/releases/download/plugin-v1.4.0/dsh-cross-device-9.10.0.tgz')
    return new Response(fileBody)
  }, async install(actual, file, version) {
    assert.deepEqual(actual, profile)
    assert.deepEqual(await readFile(file), body)
    installs++
    await put(version)
  } })
  const running = updater.snapshot().current
  await updater.check()
  await assert.rejects(updater.upgrade('1.0.0'), /update_changed/)
  await assert.rejects(updater.upgrade(manifest.version), /update_invalid/)
  assert.equal(installs, 0)
  fileBody = body
  const installing = updater.upgrade(manifest.version)
  await assert.rejects(updater.upgrade(manifest.version), /update_busy/)
  assert.deepEqual(await installing, { ok: true, installed: manifest.version })
  assert.equal(updater.snapshot().latest, manifest.version)
  assert.equal(updater.snapshot().installed, manifest.version)
  assert.equal(updater.snapshot().current, running)
  assert.equal(updater.snapshot().available, null)
  await assert.rejects(updater.upgrade(manifest.version), /update_changed/)
  assert.equal(installs, 1)
})

test('a repeat request after a lost install reply recognizes the package on disk and never downgrades it', async t => {
  const { profile, put } = await webProfile(t)
  let downloads = 0, installs = 0
  const updater = createPluginUpdater({
    profile,
    fetcher(url) {
      if (url.endsWith('.json')) return Response.json(manifest)
      downloads++
      return new Response(body)
    },
    install() { installs++ },
  })
  await updater.check()
  await put('9.11.0')
  assert.equal(updater.snapshot().available, null)
  await assert.rejects(updater.upgrade(manifest.version), /update_changed/)
  await put(manifest.version)
  assert.deepEqual(await updater.upgrade(manifest.version), { ok: true, installed: manifest.version })
  assert.equal(updater.snapshot().latest, manifest.version)
  assert.equal(updater.snapshot().available, null)
  assert.equal(downloads, 0)
  assert.equal(installs, 0)
})

test('a live profile replacement clears the offer even while release checks are cached', async t => {
  const { pkg, profile, put } = await webProfile(t)
  const notices = []
  let calls = 0, time = 1
  const updater = createPluginUpdater({ profile, now: () => time, notify: v => notices.push(v),
    fetcher() { calls++; return Response.json(manifest) } })
  const running = updater.snapshot().current
  await put(running)
  await updater.check(true)
  assert.equal(updater.snapshot().available, manifest.version)
  assert.equal(updater.snapshot().installed, running)
  const replacement = join(profile.dir, 'replacement')
  await mkdir(replacement)
  await rm(pkg, { recursive: true })
  await symlink(replacement, pkg, 'dir')
  await put(manifest.version)
  await updater.check(true)
  assert.equal(calls, 1)
  const state = updater.snapshot()
  assert.equal(state.current, running)
  assert.equal(state.installed, manifest.version)
  assert.equal(state.latest, manifest.version)
  assert.equal(state.available, null)
  assert.equal(state.tag, null)
  await put('9.9.0')
  assert.equal(updater.snapshot().available, manifest.version)
  await put('9.11.0')
  assert.equal(updater.snapshot().available, null)
  assert.deepEqual(notices, [manifest.version])
})

test('an external upgrade before a check suppresses notifications and invalid disk metadata cannot authorize installs', async t => {
  const { profile, put } = await webProfile(t)
  const notices = []
  await put(manifest.version)
  const updater = createPluginUpdater({ profile, notify: v => notices.push(v), fetcher: () => Response.json(manifest) })
  await updater.check(true)
  assert.deepEqual(notices, [])
  assert.equal(updater.snapshot().available, null)
  for (const [version, name] of [['9.10.0', 'other-package'], [['9.10.0']], ['v9.10.0']]) {
    await put(version, name)
    assert.equal(updater.snapshot().installed, undefined)
    assert.equal(updater.snapshot().can_install, false)
    await assert.rejects(updater.upgrade(manifest.version), /update_manual/)
  }
})

test('a concurrent external install during download is neither repeated nor downgraded', async t => {
  const { profile, put } = await webProfile(t)
  let installs = 0
  for (const external of [manifest.version, '9.11.0']) {
    await put('9.9.0')
    const updater = createPluginUpdater({ profile, install() { installs++ }, async fetcher(url) {
      if (url.endsWith('.json')) return Response.json(manifest)
      await put(external)
      return new Response(body)
    } })
    await updater.check()
    const request = updater.upgrade(manifest.version)
    if (external === manifest.version) assert.deepEqual(await request, { ok: true, installed: external })
    else await assert.rejects(request, /update_changed/)
    assert.equal(updater.snapshot().installed, external)
    assert.equal(updater.snapshot().available, null)
    assert.equal(installs, 0)
  }
})
