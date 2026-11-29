import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { projectArguments } from '../dist/projects.js'

test('project arguments preserve quoted names and remote paths without shell evaluation', () => {
  assert.deepEqual(projectArguments(`add-folder 'My Project' '/srv/Media Archive'`), ['add-folder', 'My Project', '/srv/Media Archive'])
  assert.deepEqual(projectArguments(String.raw`add-folder work /srv/Media\ Archive`), ['add-folder', 'work', '/srv/Media Archive'])
  assert.deepEqual(projectArguments('create "$(touch /tmp/nothing)"'), ['create', '$(touch /tmp/nothing)'])
  assert.throws(() => projectArguments('use "unterminated'), /Unclosed quote/)
})

for (const canonical of [true, false]) test(`projects use remote workspace and preserve the session (${canonical ? 'canonical' : 'legacy'} gateway)`, { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-project-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  t.after(async () => { for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 2, gateways: [{ name: 'test', url, provider: 'session-token', mode: 'token', profile: 'work' }] }))
  const projects = [], calls = []
  let cwd, revision = 1, created = 0, model = 'test'
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(data.toString())
    calls.push(message)
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    if (['runtime.describe', 'client.capabilities'].includes(message.method)) reply({})
    else if (message.method === 'model.options') reply({ provider: 'mock', model, providers: [{ slug: 'mock', name: 'Mock', models: ['test', 'alternate'] }] })
    else if (message.method === 'config.set') { model = 'alternate'; reply({}) }
    else if (message.method === 'projects.list') reply({ projects, active_id: null })
    else if (message.method === 'projects.for_cwd') reply({ project: projects.find(row => row.folders.some(folder => folder.path === message.params.cwd)) ?? null, cwd: message.params.cwd })
    else if (message.method === 'projects.create') {
      const project = { id: `p${projects.length + 1}`, slug: message.params.name.toLowerCase().replaceAll(' ', '-'), name: message.params.name, folders: [], primary_path: null }
      projects.push(project); reply({ project })
    } else if (message.method === 'projects.add_folder') {
      const project = projects.find(row => row.id === message.params.id)
      project.folders.push({ path: message.params.path, is_primary: true }); project.primary_path = message.params.path; reply({ project })
    } else if (message.method === 'session.create') {
      created++; cwd = message.params.cwd
      reply({ session_id: 'runtime', stored_session_id: 'stored', revision, info: { title: 'Hermes Thin', cwd } })
    } else if (message.method === 'session.resume') reply({ session_id: 'runtime', stored_session_id: 'stored', message_count: 1, info: { title: 'Hermes Thin', cwd }, ...(canonical ? { revision, execution_generation: 3 } : {}) })
    else if (message.method === 'session.info') {
      if (canonical) reply({ title: 'Hermes Thin', cwd, profile_name: 'work', provider: 'mock', model, ...(cwd ? { project: { id: 'p1', slug: 'my-project', name: 'My Project' } } : {}) })
      else socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method: session.info — not available on this Hermes backend' } }))
    }
    else if (message.method === 'session.mutate') { cwd = message.params.payload.cwd; revision++; reply({ session_id: 'runtime', revision, operation: 'workspace' }) }
    else if (message.method === 'session.workspace.move') { cwd = message.params.cwd; reply({ cwd }) }
    else if (message.method === 'prompt.submit') {
      reply({}); socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'message.complete', session_id: 'runtime', payload: { status: 'complete', text: `cwd ${cwd}` } } }))
    }
  }))
  async function run(input, additionalArgs = []) {
    const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir, '--gateway', 'test', ...additionalArgs], { env: { ...process.env, HERMES_SESSION_TOKEN: 'mock' }, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = '', error = ''
    child.stdout.on('data', data => { output += data }); child.stderr.on('data', data => { error += data })
    child.stdin.end(input)
    const status = await new Promise(resolve => child.once('exit', resolve))
    assert.equal(status, 0, error)
    return output
  }
  const first = await run('.project create "My Project"\n.project add-folder "My Project" "/remote/my folder"\n.project\n.project use my-project\n.status\n.model alternate\nhello\n.project create Other\n.project add-folder Other /remote/other\n.project use Other\nhello again\n.exit\n')
  assert.match(first, /My Project \(my-project\)/)
  assert.match(first, /Gateway: test\nProfile: work\nModel: mock:test\nSession: Hermes Thin\nProject: My Project/ )
  assert.match(first, /Model set: mock:alternate\nGateway: test\nProfile: work\nModel: mock:alternate\nSession: Hermes Thin\nProject: My Project/)
  assert.match(first, /cwd \/remote\/my folder/)
  assert.match(first, /cwd \/remote\/other/)
  assert.equal(created, 1)
  assert.equal(calls.some(call => call.method === 'projects.for_cwd'), !canonical)
  assert.equal(calls.find(call => call.method === 'session.create').params.cwd, '/remote/my folder')
  const moved = calls.find(call => call.method === (canonical ? 'session.mutate' : 'session.workspace.move'))
  assert.ok(moved)
  if (canonical) {
    assert.equal(moved.params.expected_revision, 1)
    assert.equal(moved.params.expected_generation, 3)
    assert.deepEqual(moved.params.payload, { cwd: '/remote/other' })
  } else assert.equal(moved.params.session_key, 'stored')
  for (const call of calls.filter(call => call.method.startsWith('projects.'))) assert.equal(call.params.profile, 'work')
  const second = await run('next message\n.exit\n')
  assert.match(second, /cwd \/remote\/other/)
  assert.equal(created, 1)
  assert.ok(calls.some(call => call.method === 'session.resume' && call.params.session_id === 'stored'))
  const switched = await run('.session Hermes Thin\n.exit\n', ['--session', 'Alternate'])
  assert.match(switched, /Using session Hermes Thin\.[\s\S]*Gateway: test\nProfile: work\nModel: mock:alternate\nSession: Hermes Thin\nProject: /)
})

test('a refused workspace mutation is never retried through the unfenced legacy API', async t => {
  const { GatewayClient } = await import('../dist/gateway.js')
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const calls = []
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(data.toString()); calls.push(message)
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    if (message.method === 'runtime.describe') reply({})
    else if (message.method === 'session.resume') reply({ session_id: 'runtime', revision: 5, execution_generation: 2 })
    else if (message.method === 'session.mutate') socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: 4009, message: 'session_busy' } }))
  }))
  const client = await GatewayClient.connect({ name: 'test', url: `http://127.0.0.1:${server.address().port}`, provider: 'token', mode: 'token' }, undefined, 'token')
  t.after(async () => { client.close(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)) })
  await assert.rejects(client.moveProjectSession('runtime', 'stored', '/remote/path'), /session_busy/)
  assert.equal(calls.filter(call => call.method === 'session.mutate').length, 1)
  assert.equal(calls.some(call => call.method === 'session.workspace.move'), false)
})

test('a project selected before the first message survives a missing remote session', { timeout: 10000 }, async t => {
  const { createStorage, gatewaySessionKey } = await import('../dist/storage.js')
  const dir = await mkdtemp(join(tmpdir(), 'hermes-project-pending-'))
  const server = new WebSocketServer({ port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const gateway = { name: 'test', url: `http://127.0.0.1:${server.address().port}`, provider: 'session-token', mode: 'token', profile: 'work' }
  const storage = createStorage(dir)
  await storage.initialize(); await storage.saveGateways([gateway])
  const session = await storage.openSession('Hermes Thin')
  session.activeGateway = gateway.url
  session.gatewaySessions = { [gatewaySessionKey(gateway)]: 'not-yet-persisted' }
  session.gatewayProjectCwds = { [gatewaySessionKey(gateway)]: '/remote/project' }
  await storage.saveSession(session)
  let createParams
  server.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(data.toString())
    const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    if (message.method === 'runtime.describe' || message.method === 'client.capabilities') reply({})
    else if (message.method === 'session.resume') socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: 404, message: 'session not found' } }))
    else if (message.method === 'session.list') reply({ sessions: [] })
    else if (message.method === 'session.create') { createParams = message.params; reply({ session_id: 'runtime', stored_session_id: 'stored' }) }
    else if (message.method === 'session.info') reply({ profile_name: 'work', provider: 'mock', model: 'test' })
    else if (message.method === 'model.options') reply({ provider: 'mock', model: 'test', providers: [] })
    else if (message.method === 'prompt.submit') { reply({}); socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'message.complete', session_id: 'runtime', payload: { status: 'complete', text: 'ok' } } })) }
  }))
  const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir, '--gateway', 'test'], { env: { ...process.env, HERMES_SESSION_TOKEN: 'mock' }, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => { child.kill(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }) })
  child.stdout.resume(); child.stderr.resume(); child.stdin.end('hello\n.exit\n')
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0)
  assert.equal(createParams.cwd, '/remote/project')
  assert.equal(createParams.cwd_explicit, true)
})
