import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { nativePath } from '../lib/transport-helper.js'

test('native WebRTC paths expose only selected ICE metadata and treat old helpers as unknown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ice-'))
  const file = join(dir, 'fixture')
  const previous = process.env.DSH_BRIDGE_GO_BIN
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_BRIDGE_GO_BIN
    else process.env.DSH_BRIDGE_GO_BIN = previous
    await rm(dir, { recursive: true, force: true })
  })
  // Use the offer slot for fixture data only. Exercise both ready-line
  // parsing and the metadata that reaches the viewer's transport.
  await writeFile(file, `#!/usr/bin/env node
    process.stdin.once('data', chunk => {
      console.log(JSON.stringify({answer: 'answer'}))
      console.log(JSON.stringify({ready: true, ...JSON.parse(JSON.parse(chunk).offer)}))
    })
    process.stdin.resume()
  `, { mode: 0o700 })
  process.env.DSH_BRIDGE_GO_BIN = file
  async function inspect(row) {
    const abort = new AbortController()
    try {
      const raw = await nativePath('webrtc', 'viewer', answer => {
        if (answer === undefined) return JSON.stringify(row)
        assert.equal(answer, 'answer')
      }, abort.signal)
      return raw.pathInfo
    } finally { abort.abort() }
  }
  const direct = { path_kind: 'direct', local_type: 'host', remote_type: 'srflx' }
  assert.deepEqual(await inspect({ ...direct, address: '192.0.2.1', ice_rtt_ms: 45, local_tunnel: true }),
    { ...direct, ice_rtt_ms: 45, local_tunnel: true })
  assert.deepEqual(await inspect({ ...direct, remote_type: 'relay', ice_rtt_ms: 4.5, local_tunnel: 'true' }),
    { path_kind: 'relay', local_type: 'host', remote_type: 'relay' })
  assert.deepEqual(await inspect({ ...direct, path_kind: 'relay' }), { ...direct, path_kind: 'relay' })
  assert.deepEqual(await inspect({ path_kind: 'direct', remote_type: 'prflx' }),
    { path_kind: 'unknown', remote_type: 'prflx' })
  assert.deepEqual(await inspect({ local_type: 'host', remote_type: 'host' }),
    { path_kind: 'unknown', local_type: 'host', remote_type: 'host' })
  assert.deepEqual(await inspect({ ...direct, remote_type: '192.0.2.2', ice_rtt_ms: 60001 }),
    { path_kind: 'unknown', local_type: 'host' })
  assert.deepEqual(await inspect({}), { path_kind: 'unknown' })
})
