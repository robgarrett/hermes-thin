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
    const reporter = createStatusReporter(terminal, { HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: path })
    reporter.report('working', 'My chat')
    reporter.report('done')
    await reporter.close()
    assert.match(output, /\x1b\]7501;state=working:app=hermes-thin:title=TXkgY2hhdA==\x1b\\/)
    assert.match(output, /\x1b\]7501;state=clear:app=hermes-thin\x1b\\/)
    assert.deepEqual(requests.map(request => request.method), ['pane.report_agent', 'pane.report_agent', 'pane.release_agent'])
    assert.deepEqual(requests.slice(0, 2).map(request => request.params.state), ['working', 'done'])
    assert.ok(requests.every(request => request.params.pane_id === 'w1:p1'))
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
