import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { createStorage } from '../dist/storage.js'

function runClient(dataDir, sessionName, input, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['dist/index.js', '--configPath', dataDir, '--session', sessionName, ...extraArgs], {
      cwd: new URL('..', import.meta.url), env: { ...process.env, HERMES_SESSION_TOKEN: 'test-token' }
    })
    let output = ''
    let errors = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Client timed out. stdout: ${output}; stderr: ${errors}`)) }, 5_000)
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errors += chunk })
    child.on('error', reject)
    child.on('exit', code => {
      clearTimeout(timer)
      code === 0 ? resolve(output) : reject(new Error(`${errors}\n${output}`))
    })
    child.stdin.end(input)
  })
}

test('saved gateways remain selectable after relaunch and conversation rename', { timeout: 15_000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hermes-thin-gateways-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url.endsWith('/api/status')) response.end(JSON.stringify({ auth_providers: ['session-token'] }))
    else if (request.url.endsWith('/api/auth/me')) response.end(JSON.stringify({ provider: 'session-token' }))
    else response.writeHead(404).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`

  const first = await runClient(dataDir, 'Hermes Thin', `.login one ${base}/one\n.login two ${base}/two\n.exit\n`)
  assert.match(first, /Authenticated one:/)
  assert.match(first, /Authenticated two:/)
  const storage = createStorage(dataDir)
  const session = await storage.openSession('Hermes Thin')
  session.gatewaySessions = { [`${base}/two`]: 'saved-conversation' }
  await storage.saveSession(session)
  await storage.moveGatewaySession(session, 'Renamed', `${base}/two`, 'Renamed')

  const second = await runClient(dataDir, 'Hermes Thin', '.login\n.exit\n')
  assert.match(second, /Gateway: two\n/)
  assert.match(second, /Gateways:\n  one:.*\n\* two:/)

  const oldRecord = await storage.openSession('Hermes Thin')
  delete oldRecord.activeGateway
  await storage.saveSession(oldRecord)
  const recovered = await runClient(dataDir, 'Hermes Thin', '.use one\n.exit\n')
  assert.match(recovered, /Saved gateways: one, two\. Use \.use <name> to select one\./)
  assert.equal((await storage.openSession('Hermes Thin')).activeGateway, `${base}/one`)
  const next = await runClient(dataDir, 'Hermes Thin', '.exit\n')
  assert.match(next, /Gateway: one\n/)
})

for (const canonical of [true, false]) test(`${canonical ? 'revisioned' : 'legacy'} rename moves the --session lookup`, { timeout: 15_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hermes-thin-relaunch-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const storage = createStorage(dataDir)
  await storage.initialize()
  await storage.saveGateways([{ name: 'test', url, mode: 'token', provider: 'session-token' }])
  const calls = []
  let connection = 0
  const conversations = new Map()
  server.on('connection', socket => {
    const runtimeId = `runtime-${++connection}`
    let currentStoredId
    socket.on('message', raw => {
      const request = JSON.parse(raw.toString())
      calls.push({ method: request.method, params: request.params })
      const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      const conversation = () => conversations.get(currentStoredId)
      if (request.method === 'runtime.describe') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id,
          error: { code: -32601, message: 'unknown method: runtime.describe' } }))
      } else if (request.method === 'profiles.list') {
        reply({ profiles: [{ name: 'primary', is_default: true }] })
      } else if (request.method === 'model.options') {
        reply({ provider: 'mock', model: 'test-model', providers: [{ slug: 'mock', name: 'Mock', models: ['test-model'] }] })
      } else if (request.method === 'session.create') {
        currentStoredId = `stored-${conversations.size + 1}`
        conversations.set(currentStoredId, { title: request.params.title, revision: 1 })
        reply({ session_id: runtimeId, stored_session_id: currentStoredId, message_count: 0,
          ...(canonical ? { revision: conversation().revision } : {}), info: { title: conversation().title } })
      } else if (request.method === 'session.resume') {
        currentStoredId = request.params.session_id
        assert.ok(conversation(), `unknown stored session ${currentStoredId}`)
        reply({ session_id: runtimeId, stored_session_id: currentStoredId, message_count: 2,
          ...(canonical ? { revision: conversation().revision } : {}), info: { title: conversation().title } })
      } else if (request.method === 'session.info') {
        assert.equal(request.params.session_id, runtimeId)
        reply({ title: conversation().title })
      } else if (request.method === 'session.mutate') {
        assert.equal(canonical, true)
        assert.equal(request.params.session_id, runtimeId)
        assert.equal(request.params.operation, 'rename')
        assert.deepEqual(request.params.payload, { title: 'Hello' })
        if (request.params.expected_revision !== conversation().revision) {
          socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id,
            error: { code: 4001, message: 'revision_conflict' } }))
        } else {
          conversation().title = request.params.payload.title
          conversation().revision++
          reply({ session_id: runtimeId, operation: 'rename', revision: conversation().revision, title: conversation().title })
        }
      } else if (request.method === 'session.title') {
        assert.equal(canonical, false)
        assert.equal(request.params.session_id, runtimeId)
        conversation().title = request.params.title
        reply({ title: conversation().title })
      } else if (request.method === 'prompt.submit') {
        assert.equal(request.params.session_id, runtimeId)
        conversation().revision++
        reply({ status: 'streaming' })
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: runtimeId, payload: { text: 'OK', status: 'complete' }
        } }))
      }
    })
  })

  try {
    const first = await runClient(dataDir, 'test', 'hello\n/title Hello\n.exit\n')
    assert.match(first, /OK/)
    assert.match(first, /Title: Hello/)
    const renamedRecord = await storage.openSession('Hello')
    assert.equal(renamedRecord.name, 'Hello')
    assert.equal(renamedRecord.gatewaySessions[url], 'stored-1')
    assert.equal(renamedRecord.gatewayTitles[url], 'Hello')

    const second = await runClient(dataDir, 'test', 'another conversation\n.session\n.session Hello\nback to first\n.exit\n')
    assert.match(second, /Hermes Thin — test/)
    assert.match(second, /Sessions on test:/)
    assert.match(second, /  Hello/)
    assert.match(second, /\* test/)
    assert.match(second, /Using session Hello\./)
    assert.equal((await storage.openSession('test')).gatewaySessions[url], 'stored-2')

    const third = await runClient(dataDir, 'Hello', 'back to first\n.exit\n')
    assert.match(third, /Resumed Hermes session \(2 messages\)/)
    assert.equal((await storage.openSession('Hello')).gatewaySessions[url], 'stored-1')
    assert.equal(calls.filter(call => call.method === 'session.create').length, 2)
    assert.equal(calls.filter(call => call.method === 'session.resume').length, canonical ? 3 : 2)
    assert.equal(calls.filter(call => call.method === 'session.mutate').length, canonical ? 2 : 0)
    assert.equal(calls.filter(call => call.method === 'session.title').length, canonical ? 0 : 1)
    assert.equal(calls.filter(call => call.method === 'slash.exec').length, 0)
    assert.equal(calls.filter(call => call.method === 'prompt.submit').length, 4)
  } finally {
    server.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('renaming one gateway preserves other gateways under the old local name', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hermes-thin-multi-gateway-'))
  try {
    const storage = createStorage(dataDir)
    await storage.initialize()
    const source = await storage.openSession('test')
    source.activeGateway = 'https://one.example'
    source.gatewaySessions = { 'https://one.example': 'one-123', 'https://two.example': 'two-123' }
    await storage.saveSession(source)
    const target = await storage.openSession('Hello')
    target.gatewaySessions = { 'https://two.example': 'two-existing' }
    await storage.saveSession(target)

    const moved = await storage.moveGatewaySession(source, 'Hello', 'https://one.example', 'Hello')
    assert.equal(moved.gatewaySessions['https://one.example'], 'one-123')
    assert.equal(moved.gatewaySessions['https://two.example'], 'two-existing')
    const remaining = await storage.openSession('test')
    assert.equal(remaining.gatewaySessions['https://one.example'], undefined)
    assert.equal(remaining.gatewaySessions['https://two.example'], 'two-123')
    await assert.rejects(storage.assertSessionNameAvailable('Hello', 'test', 'https://one.example'), /already has a conversation/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('gateway listing and profile selection persist without mixing conversations', { timeout: 15_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hermes-thin-profiles-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise(resolve => server.once('listening', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const storage = createStorage(dataDir)
  await storage.initialize()
  await storage.saveGateways([{ name: 'test', url, mode: 'token', provider: 'session-token' }])
  const calls = []
  const conversations = new Map()
  let connection = 0
  server.on('connection', socket => {
    const runtimeId = `runtime-${++connection}`
    let currentStoredId
    socket.on('message', raw => {
      const request = JSON.parse(raw.toString())
      calls.push({ method: request.method, params: request.params })
      const reply = result => socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      const conversation = () => conversations.get(currentStoredId)
      if (request.method === 'runtime.describe') {
        reply({ session_create: { sources: ['tui'] } })
      } else if (request.method === 'profiles.list') {
        reply({ profiles: [{ name: 'primary', is_default: true }, { name: 'work' }] })
      } else if (request.method === 'model.options') {
        reply({ provider: 'mock', model: request.params.profile === 'work' ? 'work-model' : 'main-model',
          providers: [{ slug: 'mock', name: 'Mock', models: ['main-model', 'work-model'] }] })
      } else if (request.method === 'session.create') {
        currentStoredId = `stored-${conversations.size + 1}`
        conversations.set(currentStoredId, { profile: request.params.profile ?? 'primary' })
        reply({ session_id: runtimeId, stored_session_id: currentStoredId, message_count: 0 })
      } else if (request.method === 'session.resume') {
        currentStoredId = request.params.session_id
        assert.ok(conversation())
        assert.equal(request.params.profile ?? 'primary', conversation().profile)
        reply({ session_id: runtimeId, stored_session_id: currentStoredId, message_count: 2 })
      } else if (request.method === 'session.info') {
        reply({ profile_name: conversation().profile, provider: 'mock', model: conversation().model ?? (conversation().profile === 'work' ? 'work-model' : 'main-model') })
      } else if (request.method === 'config.set') {
        conversation().model = request.params.value.split(' ')[0]
        reply({})
      } else if (request.method === 'prompt.submit') {
        assert.equal(request.params.profile ?? 'primary', conversation().profile)
        reply({ status: 'streaming' })
        for (const [type, payload] of [['reasoning.delta', { text: 'considering' }], ['tool.start', { name: 'skill', args_text: 'research' }]]) {
          socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, session_id: runtimeId, payload } }))
        }
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: runtimeId, payload: { text: 'OK', status: 'complete' }
        } }))
      }
    })
  })
  try {
    const first = await runClient(dataDir, 'Hermes Thin', '.login\n.status\n.profile\n.model\nhello\n.profile work\n.model\nhello work\n.profile primary\n.model\nhello again\n.profile work\n.exit\n')
    assert.match(first, /Gateways:\n\* test:/)
    assert.match(first, /Gateway: test\nProfile: primary\nModel: mock:main-model/)
    assert.match(first, /Using profile work\.\nGateway: test\nProfile: work\nModel: mock:work-model\nSession: Hermes Thin/)
    assert.match(first, /Gateway: test\nProfile: primary\nModel: mock:main-model\nSession: Hermes Thin/)
    assert.match(first, /Profiles on test:\n\* primary\n  work/)
    assert.match(first, /Models:\n\* mock:main-model\n  mock:work-model/)
    assert.match(first, /Models:\n  mock:main-model\n\* mock:work-model/)
    assert.equal((await storage.openSession('Hermes Thin')).gatewaySessions[url], 'stored-1')
    assert.equal((await storage.openSession('Hermes Thin')).gatewaySessions[`${url}#profile=work`], 'stored-2')
    assert.equal((await storage.loadGateways())[0].profile, 'work')
    const second = await runClient(dataDir, 'Hermes Thin', '.profile\n.model\nagain\n.exit\n')
    assert.match(second, /Resumed Hermes session \(2 messages\)/)
    assert.match(second, /Profiles on test:\n  primary\n\* work/)
    assert.match(second, /Models:\n  mock:main-model\n\* mock:work-model/)
    assert.equal(calls.filter(call => call.method === 'session.create').length, 2)
    assert.equal(calls.filter(call => call.method === 'session.resume').length, 3)
    const activity = await runClient(dataDir, 'Hermes Thin', 'first\n.activity off\nsecond\n.activity on\nthird\n.exit\n')
    assert.equal((activity.match(/\[Reasoning\] considering/g) ?? []).length, 2)
    assert.equal((activity.match(/\[tool.start\] name: skill \| args_text: research/g) ?? []).length, 2)
    assert.equal((activity.match(/OK/g) ?? []).length, 3)
    const switched = await runClient(dataDir, 'custom', '.profile primary\n.session\nhello\n.exit\n')
    assert.match(switched, /\* Hermes Thin/)
    assert.match(switched, /Resumed Hermes session \(2 messages\)/)
    assert.equal((await storage.openSession('Hermes Thin')).gatewaySessions[url], 'stored-1')
    const restored = await runClient(dataDir, 'Hermes Thin', '.profile\n.model\n.exit\n', ['--gateway', 'test', '--profile=work'])
    assert.match(restored, /Profiles on test:\n  primary\n\* work/)
    assert.match(restored, /Models:\n  mock:main-model\n\* mock:work-model/)
    const primary = await runClient(dataDir, 'Hermes Thin', '.profile\n.exit\n', ['--gateway', 'TEST', '--profile', 'primary'])
    assert.match(primary, /Resumed Hermes session \(2 messages\)/)
    assert.match(primary, /Profiles on test:\n\* primary\n  work/)
    assert.equal((await storage.loadGateways())[0].profile, undefined)
    const changed = await runClient(dataDir, 'Hermes Thin', '.model work-model\n.exit\n')
    assert.match(changed, /Model set: mock:work-model\nGateway: test\nProfile: primary\nModel: mock:work-model\nSession: Hermes Thin/)
  } finally {
    server.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
