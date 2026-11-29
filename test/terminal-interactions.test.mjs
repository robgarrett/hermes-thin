import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'

// The child runs in a real pseudo-terminal, but its gateway and credentials are entirely local mocks.
const ptyProxy = `
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, env=os.environ.copy())
os.close(slave)
while True:
    ready, _, _ = select.select([master, sys.stdin.fileno()], [], [], 0.1)
    if master in ready:
        try: data = os.read(master, 65536)
        except OSError: break
        if not data: break
        os.write(sys.stdout.fileno(), data)
    if sys.stdin.fileno() in ready:
        data = os.read(sys.stdin.fileno(), 65536)
        if data: os.write(master, data)
    if child.poll() is not None: break
os.close(master)
sys.exit(child.wait())
`

test('terminal answers approval and clarification and masks a secret', { timeout: 15000 }, async t => {
  if (process.platform === 'win32' || spawnSync('python3', ['-c', 'import pty']).status !== 0) return t.skip('Pseudo-terminal test requires Python 3 with pty')
  const dir = await mkdtemp(join(tmpdir(), 'hermes-terminal-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url, provider: 'session-token', mode: 'token' }] }))
  const replies = []
  let socket, submissions = 0, steered, interrupted = false, projectUsed = false
  server.on('connection', ws => {
    socket = ws
    ws.on('message', data => {
      const message = JSON.parse(data.toString())
      const reply = result => ws.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
      const ask = (id, method, params) => ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: { session_id: 'runtime', ...params } }))
      if (message.id === 'approval' && message.result) { replies.push(message.result); ask('clarify', 'clarify', { question: 'Choose a color', choices: ['red', 'blue'] }) }
      else if (message.id === 'clarify' && message.result) { replies.push(message.result); ask('secret', 'secret', { prompt: 'API key' }) }
      else if (message.id === 'secret' && message.result) { replies.push(message.result); ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'message.complete', session_id: 'runtime', payload: { status: 'complete', text: 'finished' } } })) }
      else if (message.method === 'runtime.describe' || message.method === 'client.capabilities') reply({})
      else if (message.method === 'profiles.list') reply({ profiles: [{ name: 'primary', is_default: true }] })
      else if (message.method === 'model.options') reply({ provider: 'mock', model: 'model', providers: [] })
      else if (message.method === 'session.create') reply({ session_id: 'runtime', stored_session_id: 'stored' })
      else if (message.method === 'session.history') reply({ messages: [{ role: 'user', content: 'find this message' }, { role: 'assistant', content: 'another response' }] })
      else if (message.method === 'projects.list') reply({ projects: [{ id: 'p1', name: 'My Project', slug: 'my-project', primary_path: '/remote/project', folders: [{ path: '/remote/project', is_primary: true }] }] })
      else if (message.method === 'session.resume') reply({ session_id: 'runtime', stored_session_id: 'stored', revision: 1, execution_generation: 7 })
      else if (message.method === 'session.mutate') { if (message.params.operation === 'workspace') { projectUsed = true; reply({ session_id: 'runtime', revision: 2, operation: 'workspace' }) } else reply({ session_id: 'runtime', revision: 3, operation: 'rename', title: message.params.payload.title }) }
      else if (message.method === 'session.info') reply({ execution_generation: 7, ...(projectUsed ? { project: { name: 'My Project', id: 'p1', slug: 'my-project' } } : {}) })
      else if (message.method === 'session.steer') { steered = message.params; reply({ status: 'queued' }) }
      else if (message.method === 'session.interrupt') { interrupted = true; reply({}); ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'message.complete', session_id: 'runtime', payload: { status: 'interrupted' } } })) }
      else if (message.method === 'prompt.submit') { submissions++; reply({}); if (submissions === 1) ask('approval', 'approval', { description: 'Run command?', command: 'ls', choices: ['once', 'deny'] }) }
    })
  })
  const child = spawn('python3', ['-u', '-c', ptyProxy, process.execPath, 'dist/index.js', '--gateway', 'test', '--configPath', dir], { env: { ...process.env, HERMES_SESSION_TOKEN: 'mock', NO_COLOR: '1', TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => { child.kill(); socket?.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  let output = ''
  child.stdout.on('data', data => { output += data })
  async function wait(text) {
    for (let i = 0; i < 500; i++) { if (output.includes(text)) return; await new Promise(resolve => setTimeout(resolve, 10)) }
    throw new Error(`Missing ${text}; output: ${output}`)
  }
  await wait('Hermes Thin>')
  child.stdin.write('start\n')
  await wait('Choose once/deny')
  child.stdin.write('once\n')
  await wait('Choose a color')
  child.stdin.write('blue\n')
  await wait('API key:')
  child.stdin.write('top-secret-value\n')
  await wait('finished')
  assert.deepEqual(replies, [{ choice: 'once' }, { answer: 'blue' }, { value: 'top-secret-value' }])
  assert.doesNotMatch(output, /top-secret-value/)
  child.stdin.write('long task\n')
  for (let i = 0; submissions < 2 && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(submissions, 2)
  child.stdin.write('change direction\n')
  await wait('Steer:')
  assert.equal(steered.text, 'change direction')
  assert.equal(steered.execution_generation, 7)
  child.stdin.write('\x03')
  await wait('Interrupt requested.')
  assert.equal(interrupted, true)
  await wait('Gateway status: interrupted')
  child.stdin.write('.history find this\n')
  await wait('find this message')
  assert.doesNotMatch(output, /another response/)
  child.stdin.write('.project use my-project\n')
  await wait('My Project/Hermes Thin>')
  child.stdin.write('/title Renamed Session\n')
  await wait('My Project/Renamed Session>')
  child.stdin.write('.session new-one\n')
  await wait('Using new session new-one')
  await wait('new-one>')
  assert.doesNotMatch(output, /My Project\/new-one>/)
  child.stdin.write('.exit\n')
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0)

  // A later process must reconstruct the prompt from the resumed remote session.
  const restored = spawn('python3', ['-u', '-c', ptyProxy, process.execPath, 'dist/index.js', '--gateway', 'test', '--configPath', dir, '--session', 'Renamed Session'], { env: { ...process.env, HERMES_SESSION_TOKEN: 'mock', NO_COLOR: '1', TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => restored.kill())
  let restoredOutput = ''
  restored.stdout.on('data', data => { restoredOutput += data })
  for (let i = 0; i < 500 && !restoredOutput.includes('My Project/Renamed Session>'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(restoredOutput, /My Project\/Renamed Session>/)
  restored.stdin.write('.exit\n')
  assert.equal(await new Promise(resolve => restored.once('exit', resolve)), 0)
})
