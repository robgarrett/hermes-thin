import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { createStorage } from '../dist/storage.js'
import { attachFile, localAttachmentPath } from '../dist/attachments.js'

test('accepts quoted and terminal-escaped attachment paths containing spaces', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes attach '))
  try {
    const path = join(dir, 'photo with spaces.jpg')
    await writeFile(path, 'test')
    const escaped = path.replaceAll(' ', '\\ ')
    for (const input of [path, `'${path}'`, `"${path}"`, escaped, `'${escaped}'`]) {
      const item = await attachFile(localAttachmentPath(input))
      assert.equal(item.name, 'photo with spaces.jpg')
      assert.equal(item.bytes.toString(), 'test')
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

for (const legacy of [false, true]) test(`attachments are submitted on the same session${legacy ? ' with legacy fallback' : ''}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-attachments-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const storage = createStorage(dir)
  await storage.initialize()
  await storage.saveGateways([{ name: 'test', url, mode: 'token', provider: 'session-token', profile: 'work' }])
  const file = join(dir, 'notes.txt')
  const image = join(dir, 'photo.png')
  const bad = join(dir, 'bad.txt')
  await writeFile(file, 'file contents')
  await writeFile(bad, 'bad')
  await writeFile(image, Buffer.from('89504e470d0a1a0a11223344', 'hex'))
  const calls = []
  server.on('connection', socket => socket.on('message', raw => {
    const request = JSON.parse(raw.toString())
    calls.push(request)
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
    if (request.method === 'runtime.describe') reply({})
    else if (request.method === 'model.options') reply({ provider: 'mock', model: 'test-model', providers: [] })
    else if (request.method === 'session.create') reply({ session_id: 'runtime', stored_session_id: 'stored' })
    else if (request.method === 'file.attach') {
      if (request.params.name === 'bad.txt') socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: 4000, message: 'upload rejected' } }))
      else reply({ attached: true, ref_text: '@file:notes.txt' })
    }
    else if (request.method === 'image.attach_bytes') reply({ attached: true, path: '/remote/photo.png', mime: 'image/png' })
    else if (request.method === 'prompt.submit') {
      if (legacy && request.params.attachments) socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id,
        error: { code: 4000, message: 'invalid params: attachments: Extra inputs are not permitted' } }))
      else {
        reply({ status: 'streaming' })
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: 'runtime', payload: { text: 'OK', status: 'complete' }
        } }))
      }
    }
  }))
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir], { env: { ...process.env, HERMES_SESSION_TOKEN: 'test' } })
      let text = ''
      child.stdout.on('data', data => { text += data })
      child.on('error', reject)
      child.on('exit', code => code === 0 ? resolve(text) : reject(new Error(text)))
      child.stdin.end(`.attach ${file}\n.attach ${image}\n.attachments\nlook at these\n.attachments\n.attach ${bad}\ntry upload\n.attachments\n.exit\n`)
    })
    assert.match(output, /1\. notes\.txt/)
    assert.match(output, /2\. photo\.png/)
    assert.match(output, /No queued attachments/)
    assert.match(output, /upload rejected[\s\S]*1\. bad\.txt/)
    const fileCall = calls.find(call => call.method === 'file.attach')
    const imageCall = calls.find(call => call.method === 'image.attach_bytes')
    assert.equal(fileCall.params.data_url, 'data:application/octet-stream;base64,ZmlsZSBjb250ZW50cw==')
    assert.equal(imageCall.params.content_base64, 'iVBORw0KGgoRIjNE')
    for (const call of calls.filter(call => ['file.attach', 'image.attach_bytes', 'prompt.submit'].includes(call.method))) {
      assert.equal(call.params.session_id, 'runtime')
      assert.equal(call.params.profile, 'work')
    }
    const submissions = calls.filter(call => call.method === 'prompt.submit')
    assert.equal(submissions.length, legacy ? 2 : 1)
    assert.equal(submissions[0].params.text, 'look at these\n@file:notes.txt')
    assert.deepEqual(submissions[0].params.attachments, [{ path: '/remote/photo.png', mime: 'image/png' }])
    if (legacy) assert.equal(submissions[1].params.attachments, undefined)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
