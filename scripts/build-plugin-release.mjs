// The release workflow runs this in its clean checkout of the verified tag.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [tag, output] = process.argv.slice(2)
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/
if (!output || !tag?.startsWith('plugin-v') || !stable.test(tag.slice('plugin-v'.length))) throw Error('Expected plugin-vX.Y.Z and an output directory')
const dir = fileURLToPath(new URL('../', import.meta.url))
if (existsSync(join(dir, 'lib/deployment.json'))) throw Error('Public packages must omit per-deployment configuration')
const [pkg] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', resolve(output)], { cwd: dir }))
if (pkg.name !== 'dsh-cross-device' || tag !== 'plugin-v' + pkg.version || pkg.filename !== pkg.name + '-' + pkg.version + '.tgz') throw Error('Invalid plugin package')
const data = readFileSync(join(output, pkg.filename))
if (data.length > 4 * 1024 * 1024) throw Error('Plugin package exceeds updater limit')
writeFileSync(join(output, 'dsh-cross-device-update.json'), JSON.stringify({
  tag, version: pkg.version, size: data.length, sha256: createHash('sha256').update(data).digest('hex'),
}) + '\n')
