import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { GatewayClient } from '../dist/gateway.js'

test('model selection and legacy slash fallback retain the active profile', async t => {
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const calls = []
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(data.toString())
    calls.push(message)
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    if (message.method === 'runtime.describe') reply({})
    else if (message.method === 'model.options') reply({ provider: 'mock', model: 'one', providers: [{ slug: 'mock', name: 'Mock', models: ['one', 'two'] }] })
    else if (message.method === 'config.set') reply({ confirm_required: true, confirm_message: 'Expensive model' })
    else if (message.method === 'slash.exec') socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method: slash.exec' } }))
    else if (message.method === 'command.dispatch') reply({ type: 'exec', output: 'help text' })
  }))
  const gateway = { name: 'mock', url: `http://127.0.0.1:${server.address().port}`, provider: 'token', mode: 'token', profile: 'work' }
  const client = await GatewayClient.connect(gateway, undefined, 'test-token')
  t.after(async () => { client.close(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)) })
  assert.deepEqual((await client.modelOptions('session')).providers[0].models, ['one', 'two'])
  assert.equal((await client.setModel('session', 'mock', 'two', true)).confirm_required, true)
  assert.deepEqual(await client.slash('session', '/help test'), { type: 'exec', output: 'help text' })
  const set = calls.find(call => call.method === 'config.set').params
  assert.equal(set.profile, 'work')
  assert.equal(set.value, 'two --provider mock --session')
  assert.equal(set.confirm_expensive_model, true)
  const slash = calls.find(call => call.method === 'command.dispatch').params
  assert.deepEqual(slash, { session_id: 'session', name: 'help', arg: 'test', profile: 'work' })
  await assert.rejects(client.slash('session', 'not-a-slash-command'), /Invalid slash command/)
})
