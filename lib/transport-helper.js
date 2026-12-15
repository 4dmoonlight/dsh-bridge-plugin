// Native helpers only exchange signaling over stdin/stdout. Once ready, their
// stdio becomes a byte stream for the same pinned TLS handshake as every route.
import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { Duplex } from 'node:stream'
import { once } from 'node:events'
import { pathInfo } from './route-policy.js'

const files = { tailcat: 'bridge-go', webrtc: 'bridge-go', iroh: 'bridge-iroh' }
const downloads = new Map()
const manifest = new URL('./transport-assets.json', import.meta.url)
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version

function executable(path) {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

function resolveHelper(name) {
  const override = process.env[name === 'bridge-go' ? 'DSH_BRIDGE_GO_BIN' : 'DSH_BRIDGE_IROH_BIN']
  if (override) return isAbsolute(override) && executable(override) ? { path: override } : null
  const local = fileURLToPath(new URL('../.build/' + name, import.meta.url))
  if (!existsSync(manifest)) return executable(local) ? { path: local } : null
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return null
  const asset = name + '-darwin-arm64'
  const hash = JSON.parse(readFileSync(manifest))[asset]
  if (!/^[a-f0-9]{64}$/.test(hash)) return null
  const dir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'cross-device', 'bin', hash)
  return { path: join(dir, name), dir, hash, asset }
}

async function install({ path, dir, hash, asset }) {
  if (!hash) return path
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  if (executable(path) && digest(readFileSync(path)) === hash) return path
  const url = 'https://github.com/4dmoonlight/dsh-bridge-plugin/releases/download/plugin-v' + version + '/' + asset
  const response = await fetch(url, { signal: AbortSignal.timeout(90000) })
  if (!response.ok) throw Error('helper_missing')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 96 * 1024 * 1024) throw Error('helper_missing')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  if (digest(bytes) !== hash) throw Error('helper_missing')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(dir, 'download-'))
  try {
    await writeFile(join(stage, asset), bytes, { mode: 0o700 })
    await rename(join(stage, asset), path)
  } finally { await rm(stage, { recursive: true, force: true }) }
  return path
}

async function binary(name) {
  const helper = resolveHelper(name)
  if (!helper) throw Error('helper_missing')
  if (!downloads.has(helper.path)) {
    downloads.set(helper.path, install(helper).catch(error => {
      downloads.delete(helper.path)
      throw error
    }))
  }
  return downloads.get(helper.path)
}

export function prepareHelpers(log) {
  for (const route of ['tailcat', 'iroh']) {
    void binary(files[route]).catch(() => log('route.skipped', { route, reason: 'helper_missing' }))
  }
}

// Do not attach a line reader that can consume the start of a TLS record.
async function readLine(stream, signal) {
  const chunks = []
  let total = 0
  for (;;) {
    signal.throwIfAborted()
    const data = stream.read()
    if (!data) {
      if (stream.destroyed || stream.readableEnded) throw Error('negotiation')
      await once(stream, 'readable', { signal })
      continue
    }
    const end = data.indexOf(10)
    total += end < 0 ? data.length : end
    if (total > 32768) throw Error('negotiation')
    if (end < 0) { chunks.push(data); continue }
    chunks.push(data.subarray(0, end))
    if (end + 1 < data.length) stream.unshift(data.subarray(end + 1))
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
}

export async function nativePath(route, role, exchange, signal) {
  const name = files[route]
  if (!name) throw Error('unsupported')
  const path = await binary(name)
  signal.throwIfAborted()
  const child = spawn(path, [route, role], { stdio: ['pipe', 'pipe', 'ignore'] })
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill()
    child.stdin.destroy()
    child.stdout.destroy()
  }
  const dead = new AbortController()
  const lifetime = AbortSignal.any([signal, dead.signal])
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.once('error', () => dead.abort())
  child.once('exit', () => dead.abort())
  lifetime.addEventListener('abort', stop, { once: true })
  const send = data => child.stdin.write(JSON.stringify(data) + '\n')
  try {
    if (role === 'host') {
      send({})
      const { offer } = await readLine(child.stdout, lifetime)
      if (typeof offer !== 'string' || !offer) throw Error('negotiation')
      send({ answer: await exchange(offer) })
    } else {
      send({ offer: await exchange() })
      const { answer } = await readLine(child.stdout, lifetime)
      if (typeof answer !== 'string' || !answer) throw Error('negotiation')
      await exchange(answer)
    }
    const reply = await readLine(child.stdout, lifetime)
    if (reply.ready !== true) throw Error('negotiation')
    lifetime.throwIfAborted()
    const raw = Duplex.from({ readable: child.stdout, writable: child.stdin })
    if (route === 'webrtc') raw.pathInfo = pathInfo(route, reply)
    raw.on('error', () => {})
    raw.once('close', stop)
    return raw
  } catch (error) { stop(); throw error }
}
