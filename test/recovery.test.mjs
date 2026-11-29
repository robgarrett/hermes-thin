import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'

// A dropped prompt must resume the durable conversation and must never submit the turn twice.
test('reconnects after a lost turn without resubmitting it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-recovery-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url, provider: 'session-token', mode: 'token' }] }))
  let submitted = 0, resumed = 0
  server.on('connection', socket => socket.on('message', data => {
    const msg = JSON.parse(data.toString())
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
    if (msg.method === 'runtime.describe' || msg.method === 'client.capabilities') reply({})
    else if (msg.method === 'profiles.list') reply({ profiles: [{ name: 'primary', is_default: true }] })
    else if (msg.method === 'model.options') reply({ provider: 'test', model: 'test', providers: [] })
    else if (msg.method === 'session.create') reply({ session_id: 'live', stored_session_id: 'stored' })
    else if (msg.method === 'prompt.submit') { submitted++; socket.terminate() }
    else if (msg.method === 'session.resume') { resumed++; reply({ session_id: 'resumed', stored_session_id: 'stored', inflight: { streaming: true, assistant: 'partial answer' } }) }
    else if (msg.method === 'session.info') reply({ title: 'Hermes Thin' })
  }))
  const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir, '--gateway', 'test'], { env: { ...process.env, HERMES_SESSION_TOKEN: 'token' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stdin.end('hello\n.exit\n')
  const status = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(status, 0)
  assert.equal(submitted, 1)
  assert.equal(resumed, 1)
  assert.match(output, /Reconnected to the same Hermes session/)
  assert.match(output, /partial answer/)
  assert.match(output, /still working/)
})

test('reports an unknown outcome when reconnection attempts fail', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-recovery-fail-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url, provider: 'session-token', mode: 'token' }] }))
  let connections = 0, prompts = 0
  server.on('connection', socket => {
    connections++
    if (connections > 1) { socket.terminate(); return }
    socket.on('message', data => {
      const msg = JSON.parse(data.toString())
      const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      if (msg.method === 'runtime.describe' || msg.method === 'client.capabilities') reply({})
      else if (msg.method === 'profiles.list') reply({ profiles: [{ name: 'primary', is_default: true }] })
      else if (msg.method === 'model.options') reply({ provider: 'test', model: 'test', providers: [] })
      else if (msg.method === 'session.create') reply({ session_id: 'live', stored_session_id: 'stored' })
      else if (msg.method === 'prompt.submit') { prompts++; socket.terminate() }
    })
  })
  const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir, '--gateway', 'test'], { env: { ...process.env, HERMES_SESSION_TOKEN: 'token' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => { child.kill(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stdin.end('hello\n.exit\n')
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0)
  assert.equal(prompts, 1)
  assert.equal(connections, 4)
  assert.match(output, /Reconnection failed/)
  assert.match(output, /outcome is unknown; it was not resent/)
})
