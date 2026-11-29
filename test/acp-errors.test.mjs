import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'

/** Start a real ACP stdio process connected exclusively to a localhost mock gateway. */
async function fixture(t, onGateway, clientCapabilities = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-acp-errors-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url: `http://127.0.0.1:${server.address().port}`, provider: 'session-token', mode: 'token' }] }))
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(data.toString())
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    if (message.method === 'runtime.describe' || message.method === 'client.capabilities') reply({})
    else if (message.method === 'session.create') reply({ session_id: 'runtime', stored_session_id: 'stored' })
    else onGateway(socket, message, reply)
  }))
  const child = spawn(process.execPath, ['dist/index.js', '--acp', '--gateway', 'test', '--configPath', dir], { env: { ...process.env, HERMES_SESSION_TOKEN: 'mock-token' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => { child.kill(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const pending = new Map(), notifications = [], inbound = []
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'session/update') notifications.push(message.params)
    else if (message.method) inbound.push(message)
    else if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) }
  })
  let id = 0
  function send(value) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`) }
  function request(method, params) { const requestId = ++id; return new Promise(resolve => { pending.set(requestId, resolve); send({ id: requestId, method, params }) }) }
  async function waitFor(predicate) {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
    throw new Error('Timed out waiting for mock ACP activity')
  }
  await request('initialize', { protocolVersion: 1, clientCapabilities })
  const session = await request('session/new', { cwd: '/workspace', mcpServers: [] })
  assert.ok(session.result?.sessionId)
  return { request, send, waitFor, sessionId: session.result.sessionId, inbound, notifications }
}

function event(socket, type, payload = {}) {
  socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, session_id: 'runtime', payload } }))
}

test('ACP cancellation interrupts the admitted turn and rejects simultaneous prompts', { timeout: 10000 }, async t => {
  let submitted = false, interrupted = false
  const app = await fixture(t, (socket, message, reply) => {
    if (message.method === 'prompt.submit') { submitted = true; reply({}) }
    else if (message.method === 'session.interrupt') { interrupted = true; reply({}); event(socket, 'message.complete', { status: 'interrupted' }) }
  })
  const prompt = app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'text', text: 'work' }] })
  await app.waitFor(() => submitted)
  const second = await app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'text', text: 'second' }] })
  assert.ok(second.error)
  app.send({ method: 'session/cancel', params: { sessionId: app.sessionId } })
  assert.equal((await prompt).result.stopReason, 'cancelled')
  assert.equal(interrupted, true)
})

test('ACP forwards denied permissions and does not offer choices forbidden by the gateway', { timeout: 10000 }, async t => {
  let gatewayAnswer
  const app = await fixture(t, (socket, message, reply) => {
    if (message.id === 'approval' && message.result) { gatewayAnswer = message.result; event(socket, 'message.complete', { status: 'complete', text: 'done' }) }
    else if (message.method === 'prompt.submit') {
      reply({})
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'approval', method: 'approval', params: { request_id: 'call', choices: ['once', 'deny'], command: 'rm test' } }))
    }
  })
  const prompt = app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'text', text: 'run' }] })
  await app.waitFor(() => app.inbound.length > 0)
  const permission = app.inbound[0]
  assert.equal(permission.method, 'session/request_permission')
  assert.deepEqual(permission.params.options.map(option => option.optionId), ['once', 'deny'])
  app.send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'deny' } } })
  assert.equal((await prompt).result.stopReason, 'end_turn')
  assert.deepEqual(gatewayAnswer, { choice: 'deny' })
})

test('ACP rejects unknown sessions, missing local-file support, and invalid images', { timeout: 10000 }, async t => {
  const app = await fixture(t, () => {})
  const wrong = await app.request('session/prompt', { sessionId: 'unknown', prompt: [{ type: 'text', text: 'x' }] })
  assert.ok(wrong.error)
  const file = await app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'resource_link', uri: 'file:///tmp/example.txt', name: 'example.txt' }] })
  assert.match(file.error.message, /read_text_file/)
  const image = await app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('not an image').toString('base64') }] })
  assert.match(image.error.message, /invalid image/i)
  const missing = await app.request('session/load', { sessionId: 'absent', cwd: '/workspace', mcpServers: [] })
  assert.ok(missing.error)
})

test('ACP uploads editor-provided text and image content to the mock gateway', { timeout: 10000 }, async t => {
  const calls = []
  const app = await fixture(t, (socket, message, reply) => {
    calls.push(message)
    if (message.method === 'file.attach') reply({ attached: true, ref_text: '[file:notes.txt]' })
    else if (message.method === 'image.attach_bytes') reply({ attached: true, path: '/remote/image.png', mime: 'image/png' })
    else if (message.method === 'prompt.submit') { reply({}); event(socket, 'message.complete', { status: 'complete', text: 'ok' }) }
  }, { fs: { readTextFile: true } })
  const png = Buffer.from('89504e470d0a1a0a00010203', 'hex')
  const prompt = app.request('session/prompt', { sessionId: app.sessionId, prompt: [
    { type: 'text', text: 'Review these' },
    { type: 'resource_link', uri: 'file:///workspace/notes.txt', name: 'notes.txt' },
    { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
  ] })
  await app.waitFor(() => app.inbound.length > 0)
  const read = app.inbound[0]
  assert.equal(read.method, 'fs/read_text_file')
  assert.equal(read.params.path, '/workspace/notes.txt')
  app.send({ id: read.id, result: { content: 'local notes' } })
  assert.equal((await prompt).result.stopReason, 'end_turn')
  const uploaded = calls.find(call => call.method === 'file.attach')
  assert.equal(Buffer.from(uploaded.params.data_url.split(',')[1], 'base64').toString(), 'local notes')
  assert.equal(calls.find(call => call.method === 'image.attach_bytes').params.content_base64, png.toString('base64'))
  const submitted = calls.find(call => call.method === 'prompt.submit')
  assert.match(submitted.params.text, /Review these\n\[file:notes.txt\]/)
  assert.deepEqual(submitted.params.attachments, [{ path: '/remote/image.png', mime: 'image/png' }])
})

test('withdrawn gateway approval cancels the editor request without returning a late decision', { timeout: 10000 }, async t => {
  let gatewaySocket, gatewayReplies = 0
  const app = await fixture(t, (socket, message, reply) => {
    if (message.id === 'approval') gatewayReplies++
    if (message.method === 'prompt.submit') {
      gatewaySocket = socket
      reply({})
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: 'approval', method: 'approval', params: { request_id: 'call', choices: ['once', 'deny'], command: 'ls' } }))
    }
  })
  const prompt = app.request('session/prompt', { sessionId: app.sessionId, prompt: [{ type: 'text', text: 'work' }] })
  await app.waitFor(() => app.inbound.some(message => message.method === 'session/request_permission'))
  const permission = app.inbound.find(message => message.method === 'session/request_permission')
  event(gatewaySocket, 'request.cancel', { id: 'approval', method: 'approval', reason: 'resolved' })
  await app.waitFor(() => app.inbound.some(message => message.method === '$/cancel_request'))
  app.send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId: 'once' } } })
  event(gatewaySocket, 'message.complete', { status: 'complete' })
  assert.equal((await prompt).result.stopReason, 'end_turn')
  assert.equal(gatewayReplies, 0)
})
