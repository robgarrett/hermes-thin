import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocketServer } from 'ws'

// Exercise the actual stdio process against a local gateway, including reverse RPC approvals.
test('ACP bridges separate sessions, streams activity and requests approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-acp-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const port = server.address().port
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url: `http://127.0.0.1:${port}`, provider: 'session-token', mode: 'token' }] }))
  let count = 0
  const calls = []
  const approval = new Promise(resolve => {
    server.on('connection', socket => {
      let sid
      socket.on('message', data => {
        const message = JSON.parse(data.toString())
        if (!message.method) { if (message.id === 'approval-1') resolve(message.result); return }
        calls.push(message)
        const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
        if (message.method === 'runtime.describe') reply({})
        else if (message.method === 'client.capabilities') reply({})
        else if (message.method === 'session.create') { sid = `remote-${++count}`; reply({ session_id: sid, stored_session_id: `stored-${count}` }) }
        else if (message.method === 'session.resume') { sid = 'remote-restored'; reply({ session_id: sid, stored_session_id: message.params.session_id, message_count: 2 }) }
        else if (message.method === 'session.history') reply({ messages: [{ role: 'user', content: 'previous question' }, { role: 'assistant', content: 'previous answer' }] })
        else if (message.method === 'prompt.submit') {
          reply({})
          const event = (type, payload) => socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, session_id: sid, payload } }))
          event('reasoning.delta', { text: 'thinking' })
          event('tool.start', { id: 'tool1', name: 'shell' })
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'approval-1', method: 'approval', params: { request_id: 'tool1', command: 'ls' } }))
          event('tool.complete', { id: 'tool1', output: 'done' })
          event('message.delta', { text: 'hello' })
          event('message.complete', { status: 'complete' })
        }
      })
    })
  })
  const child = spawn(process.execPath, ['dist/index.js', '--acp', '--gateway', 'test', '--configPath', dir], { env: { ...process.env, HERMES_SESSION_TOKEN: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const pending = new Map(), updates = []
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'session/update') updates.push(message.params.update)
    else if (message.method === 'session/request_permission') child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: 'once' } } })}\n`)
    else if (message.id != null) { const done = pending.get(message.id); pending.delete(message.id); done(message) }
  })
  let id = 0
  function request(method, params) {
    const next = ++id
    return new Promise(resolve => { pending.set(next, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: next, method, params })}\n`) })
  }
  const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} })
  assert.equal(init.result.protocolVersion, 1)
  const first = await request('session/new', { cwd: '/local/project', mcpServers: [] })
  const second = await request('session/new', { cwd: '/local/project', mcpServers: [] })
  assert.notEqual(first.result.sessionId, second.result.sessionId)
  const response = await request('session/prompt', { sessionId: first.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] })
  assert.deepEqual(response.result, { stopReason: 'end_turn' })
  assert.deepEqual(await approval, { choice: 'once' })
  assert.deepEqual(updates.map(update => update.sessionUpdate), ['agent_thought_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk'])
  assert.equal(calls.filter(call => call.method === 'client.capabilities').length, 2)
  assert.equal(calls.find(call => call.method === 'prompt.submit').params.session_id, 'remote-1')
  assert.equal(stderr, '')
  // A second process has no in-memory session state, so loading proves the durable mapping works.
  const restored = spawn(process.execPath, ['dist/index.js', '--acp', '--gateway', 'test', '--configPath', dir], { env: { ...process.env, HERMES_SESSION_TOKEN: 'test' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => restored.kill())
  const received = [], waiting = new Map()
  createInterface({ input: restored.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'session/update') received.push(message.params.update)
    else if (message.id != null) { waiting.get(message.id)?.(message); waiting.delete(message.id) }
  })
  function restoredRequest(requestId, method, params) {
    return new Promise(resolve => { waiting.set(requestId, resolve); restored.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`) })
  }
  const initialized = await restoredRequest(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
  assert.equal(initialized.result.agentCapabilities.loadSession, true)
  const loaded = await restoredRequest(2, 'session/load', { sessionId: first.result.sessionId, cwd: '/local/project', mcpServers: [] })
  assert.deepEqual(loaded.result, {})
  assert.deepEqual(received.map(row => [row.sessionUpdate, row.content.text]), [
    ['user_message_chunk', 'previous question'], ['agent_message_chunk', 'previous answer']
  ])
  restored.stdin.end()
  child.stdin.end()
})
