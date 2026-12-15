// Stable plugin releases include a checksum manifest alongside the npm package.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = 'https://github.com/4dmoonlight/dsh-bridge-plugin'
const MANIFEST = REPO + '/releases/latest/download/dsh-cross-device-update.json'
const NAME = 'dsh-cross-device'
export const PLUGIN_VERSION = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
const MAX_PACKAGE = 4 * 1024 * 1024
const CHECK_INTERVAL = 6 * 3600_000
const currentVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version

function error(code, status = 502) { return Object.assign(new Error(code), { status }) }

function newer(a, b) {
  const from = b.split('.').map(Number)
  const diff = a.split('.').map((part, i) => Number(part) - from[i])
  return (diff.find(n => n !== 0) ?? 0) > 0
}

async function bytes(response, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > limit) throw error('update_invalid')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function latest(fetcher) {
  const res = await fetcher(MANIFEST, { signal: AbortSignal.timeout(10000), cache: 'no-store' })
  if (res.status === 404) return null // No plugin release has been published yet.
  if (!res.ok) throw error('update_unavailable')
  const m = JSON.parse(await bytes(res, 4096))
  if (typeof m?.version !== 'string' || !PLUGIN_VERSION.test(m.version) || typeof m.tag !== 'string' ||
      !m.tag.startsWith('plugin-v') || !PLUGIN_VERSION.test(m.tag.slice('plugin-v'.length)) ||
      typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256) ||
      !Number.isSafeInteger(m.size) || m.size < 1 || m.size > MAX_PACKAGE) throw error('update_invalid')
  const file = NAME + '-' + m.version + '.tgz'
  return { version: m.version, sha256: m.sha256, size: m.size, tag: m.tag, file,
    url: REPO + '/releases/download/' + m.tag + '/' + file }
}

async function installPackage(profile, file, version) {
  // Use the host's package manager and profile lock, including its bundled pnpm on Desktop.
  const operations = createRequire(profile.installAnchor).resolve('@deepseek-ai/dsh-plugin-manager/operations')
  const { runPluginCommand } = await import(pathToFileURL(operations).href)
  const result = await runPluginCommand({ profile: profile.name, dir: profile.dir, home: profile.home,
    cwd: profile.dir, installAnchor: profile.installAnchor }, ['add', '--ignore-scripts', await realpath(file)], {
    ...profile.packageManager, execution: 'service', idleTimeoutMs: 120000, lookupTimeoutMs: 15000, expected: { name: NAME, version }, lockWaitMs: 120000, outputBytes: 4096,
  })
  if (result.exitCode !== 0) throw error('update_install_failed')
}

export function createPluginUpdater({ profile, notify, fetcher = fetch, install = installPackage, now = Date.now }) {
  let release, checked = 0, retryAt = 0, checkRequest, failed = false, installing = false
  let notified, lastConfirmed, closed = false
  // The loaded module can outlive an external install. Follow the profile's
  // live entry, even when the package manager has replaced a source symlink.
  const manifestPath = profile?.dir && join(profile.dir, 'node_modules', NAME, 'package.json')
  function diskVersion() {
    if (!manifestPath) return
    try {
      const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (pkg?.name === NAME && typeof pkg.version === 'string' && PLUGIN_VERSION.test(pkg.version)) return pkg.version
    } catch { /* The profile may be unavailable or in the middle of an install. */ }
  }
  function snapshot() {
    const installed = diskVersion()
    const available = release && newer(release.version, currentVersion) && (!installed || newer(release.version, installed))
    return { current: currentVersion, latest: release?.version ?? null, available: available ? release.version : null,
      tag: available ? release.tag : null, profile: profile?.name, can_install: Boolean(installed && profile?.installAnchor),
      installed, checking: Boolean(checkRequest), installing, checked, failed }
  }
  async function check(force = false) {
    if (checkRequest) return checkRequest
    if (closed || now() < (force ? (checked ? checked + 15000 : 0) : retryAt)) return
    checkRequest = (async () => {
      try {
        release = await latest(fetcher)
        failed = false
        retryAt = now() + CHECK_INTERVAL
        if (!closed && snapshot().available && notified !== release.version) {
          notified = release.version
          notify?.(release.version)
        }
      } catch {
        release = null
        failed = true
        retryAt = now() + 15 * 60000
      } finally { checked = now(); checkRequest = null }
    })()
    return checkRequest
  }
  async function upgrade(version) {
    if (checkRequest) await checkRequest
    if (installing) throw error('update_busy', 409)
    const target = release
    if (!target || version !== target.version || !newer(version, currentVersion)) throw error('update_changed', 409)
    function needsInstall() {
      const existing = diskVersion()
      if (!existing || !profile?.installAnchor) throw error('update_manual', 409)
      // Acknowledge an external install once if the original reply was lost.
      if (newer(existing, version) || (existing === version && lastConfirmed === version)) throw error('update_changed', 409)
      return existing !== version
    }
    installing = true
    try {
      if (needsInstall()) {
        const res = await fetcher(target.url, { signal: AbortSignal.timeout(30000) })
        if (!res.ok) throw error('update_download_failed')
        const data = await bytes(res, target.size)
        if (data.length !== target.size || createHash('sha256').update(data).digest('hex') !== target.sha256) throw error('update_invalid')
        // The profile lockfile references this local tarball on future reinstalls.
        const dir = join(profile.dir, '.dsh-cross-device', 'releases', target.sha256)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        const file = join(dir, target.file)
        const temp = file + '.' + randomUUID()
        try {
          await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
          await rename(temp, file)
        } finally { await rm(temp, { force: true }) }
        // Another installer might have finished while we downloaded the package.
        if (needsInstall()) await install(profile, file, version)
        if (diskVersion() !== version) throw error('update_install_failed')
      }
      lastConfirmed = version
      return { ok: true, installed: version }
    } catch (err) {
      if (err.status) throw err
      throw error('update_install_failed')
    } finally { installing = false }
  }
  return { snapshot, check, upgrade, close() { closed = true } }
}
