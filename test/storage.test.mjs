import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStorage, gatewaySessionKey } from '../dist/storage.js'

test('migrates gateway and auth records without mixing gateway identities', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-storage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = createStorage(dir)
  await storage.initialize()
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, gateway: { url: 'https://one.example', provider: 'github' } }))
  const gateways = await storage.loadGateways()
  assert.deepEqual(gateways, [{ name: 'one.example', url: 'https://one.example', provider: 'github', mode: 'browser' }])
  const token = { gatewayUrl: 'https://one.example', accessToken: 'a', refreshToken: 'b', expiresAt: 5, provider: 'github' }
  await writeFile(join(dir, 'auth.json'), JSON.stringify(token))
  assert.deepEqual(await storage.loadAuths(), { [token.gatewayUrl]: token })
  const second = { ...token, gatewayUrl: 'https://two.example', accessToken: 'other' }
  await storage.saveGateways([...gateways, { name: 'two', url: second.gatewayUrl, provider: 'github', mode: 'browser', profile: 'work' }])
  await storage.saveAuths({ [token.gatewayUrl]: token, [second.gatewayUrl]: second })
  assert.equal((await storage.loadGateways()).length, 2)
  assert.equal((await storage.loadAuths())[second.gatewayUrl].accessToken, 'other')
  if (process.platform !== 'win32') assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o077, 0)
  assert.equal((await readdir(dir)).some(name => name.endsWith('.tmp')), false)
})

test('moving a session preserves its project only in the matching gateway and profile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-storage-project-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = createStorage(dir); await storage.initialize()
  const primary = gatewaySessionKey({ url: 'https://example.test' })
  const work = gatewaySessionKey({ url: 'https://example.test', profile: 'work' })
  const record = await storage.openSession('Old')
  record.activeGateway = 'https://example.test'
  record.gatewaySessions = { [primary]: 'primary-id', [work]: 'work-id' }
  record.gatewayProjectCwds = { [primary]: '/primary', [work]: '/work' }
  await storage.saveSession(record)
  await storage.moveGatewaySession(record, 'New', work, 'New')
  const old = await storage.openSession('Old'), moved = await storage.openSession('New')
  assert.equal(old.activeGateway, 'https://example.test')
  assert.equal(moved.activeGateway, 'https://example.test')
  assert.deepEqual(old.gatewayProjectCwds, { [primary]: '/primary' })
  assert.deepEqual(moved.gatewayProjectCwds, { [work]: '/work' })
  assert.equal(moved.gatewaySessions[work], 'work-id')
  await storage.moveGatewaySession(old, 'New', primary, 'New')
  await assert.rejects(storage.assertSessionNameAvailable('New', 'Old', primary), /already has a conversation/)
})

test('rejects invalid saved state and unsafe session names', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-storage-invalid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storage = createStorage(dir); await storage.initialize()
  await assert.rejects(storage.openSession(''), /printable/)
  await assert.rejects(storage.openSession('bad\nname'), /printable/)
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'bad', url: 'x', mode: 'bad', provider: 'test' }] }))
  await assert.rejects(storage.loadGateways(), /Invalid gateway/)
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ version: 2, tokens: { 'https://example.test': { gatewayUrl: 'wrong' } } }))
  await assert.rejects(storage.loadAuths(), /Invalid auth/)
  assert.equal((await readFile(join(dir, 'state.json'), 'utf8')).includes('bad'), true)
})
