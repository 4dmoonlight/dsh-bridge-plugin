// The release workflow runs this in its clean checkout of the verified tag.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [tag, output, mode] = process.argv.slice(2)
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
if (!output || !tag?.startsWith('plugin-v') || !stable.test(tag.slice('plugin-v'.length))) throw Error('Expected plugin-vX.Y.Z and an output directory')
const dir = fileURLToPath(new URL('../', import.meta.url))
if (existsSync(join(dir, 'lib/deployment.json'))) throw Error('Public packages must omit per-deployment configuration')
const manifest = join(dir, 'lib/transport-assets.json')
if (existsSync(manifest)) throw Error('Unexpected local transport manifest')
if (mode === '--native') {
  const assets = {}
  for (const arch of ['arm64', 'x64']) {
    for (const name of ['bridge-go', 'bridge-iroh']) {
      const asset = name + '-darwin-' + arch
      const bytes = readFileSync(join(output, asset))
      const cpu = arch === 'arm64' ? 0x0100000c : 0x01000007
      if (bytes.length > 96 * 1024 * 1024 || bytes.readUInt32LE() !== 0xfeedfacf || bytes.readUInt32LE(4) !== cpu) {
        throw Error('Unexpected macOS executable: ' + asset)
      }
      assets[asset] = createHash('sha256').update(bytes).digest('hex')
    }
  }
  writeFileSync(manifest, JSON.stringify(assets) + '\n', { flag: 'wx' })
}
let pkg
try {
  const packages = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', resolve(output)], { cwd: dir }))
  pkg = packages[0]
  if (mode === '--native' && !pkg.files.some(file => file.path === 'lib/transport-assets.json')) throw Error('Missing helper hashes')
} finally {
  if (mode === '--native') unlinkSync(manifest)
}
if (pkg.name !== 'dsh-cross-device' || tag !== 'plugin-v' + pkg.version || pkg.filename !== pkg.name + '-' + pkg.version + '.tgz') throw Error('Invalid plugin package')
const data = readFileSync(join(output, pkg.filename))
if (data.length > 4 * 1024 * 1024) throw Error('Plugin package exceeds updater limit')
writeFileSync(join(output, 'dsh-cross-device-update.json'), JSON.stringify({
  tag, version: pkg.version, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
}) + '\n')
