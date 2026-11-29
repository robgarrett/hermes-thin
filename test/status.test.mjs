import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { createStatusReporter } from '../dist/status.js'

test('reports ordered Herdr socket states and OSC status, then releases the pane', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-status-'))
  const path = join(dir, 'herdr.sock')
  const requests = []
  const server = createServer(socket => {
    socket.once('data', data => {
      requests.push(JSON.parse(data.toString()))
      socket.end('{"result":{}}\n')
    })
  })
  await new Promise(resolve => server.listen(path, resolve))
  let output = ''
  const terminal = new Writable({ write(chunk, _encoding, callback) { output += chunk.toString(); callback() } })
  terminal.isTTY = true
  try {
    const reporter = createStatusReporter(terminal, { HERDR_ENV: '1', HERDR_BIN_PATH: '/bin/herdr', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: path })
    reporter.setSession({ name: 'My chat', configPath: '/tmp/thin', gateway: 'remote', profile: 'work', entryPath: '/app/dist/index.js' })
    reporter.report('working', 'My chat')
    while (requests.length < 1) await new Promise(resolve => setTimeout(resolve, 5))
    reporter.setSession({ name: 'Second chat', configPath: '/tmp/thin', gateway: 'remote', entryPath: '/app/dist/index.js' })
    reporter.report('done')
    while (!requests.some(request => request.params.state === 'idle')) await new Promise(resolve => setTimeout(resolve, 5))
    await reporter.close()
    assert.match(output, /\x1b\]7501;state=working:app=hermes-thin:title=TXkgY2hhdA==\x1b\\/)
    assert.match(output, /\x1b\]7501;state=clear:app=hermes-thin\x1b\\/)
    assert.equal(requests[0].method, 'pane.report_agent')
    assert.equal(requests.at(-1).method, 'pane.release_agent')
    assert.equal(requests[0].params.state, 'working')
    const lastReport = requests.at(-2)
    assert.equal(lastReport.params.state, 'idle')
    assert.ok(requests.every(request => request.params.pane_id === 'w1:p1'))
    assert.deepEqual(requests[0].params.resume_argv, ['node', '/app/dist/index.js', '--session', 'My chat', '--configPath', '/tmp/thin', '--gateway', 'remote', '--profile=work'])
    assert.deepEqual(lastReport.params.resume_argv, ['node', '/app/dist/index.js', '--session', 'Second chat', '--configPath', '/tmp/thin', '--gateway', 'remote', '--profile='])
    assert.notEqual(requests[0].params.agent_session_id, lastReport.params.agent_session_id)
    assert.ok(requests.every((request, index) => index === 0 || request.params.seq > requests[index - 1].params.seq))
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('skips resume argv when Herdr cannot safely restore the session name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-status-invalid-'))
  const path = join(dir, 'herdr.sock')
  const requests = []
  const server = createServer(socket => socket.once('data', data => {
    requests.push(JSON.parse(data.toString()))
    socket.end('{}\n')
  }))
  await new Promise(resolve => server.listen(path, resolve))
  const output = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  try {
    const reporter = createStatusReporter(output, { HERDR_ENV: '1', HERDR_BIN_PATH: '/bin/herdr', HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: path })
    reporter.setSession({ name: "Rob's chat", configPath: '/tmp/thin', entryPath: '/app/dist/index.js' })
    reporter.report('blocked')
    while (requests.length < 1) await new Promise(resolve => setTimeout(resolve, 5))
    await reporter.close()
    assert.equal(requests[0].params.state, 'blocked')
    assert.match(requests[0].params.message, /sign-in/)
    assert.equal(requests[0].params.resume_argv, undefined)
    assert.equal(requests.at(-1).method, 'pane.release_agent')
    const count = requests.length
    const outside = createStatusReporter(output, { HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: path, HERDR_BIN_PATH: '/bin/herdr' })
    outside.report('working')
    await outside.close()
    assert.equal(requests.length, count)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
