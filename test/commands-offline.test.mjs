import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

for (const exitCommand of ['.exit', '.quit', '.bye']) test(`${exitCommand} exits after offline status and help`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-commands-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const child = spawn(process.execPath, ['dist/index.js', '--configPath', dir], { stdio: ['pipe', 'pipe', 'pipe'] })
  let output = '', error = ''
  child.stdout.on('data', data => { output += data }); child.stderr.on('data', data => { error += data })
  child.stdin.end(`.status\n.help\n.activity off\n.activity\n${exitCommand}\n`)
  assert.equal(await new Promise(resolve => child.once('exit', resolve)), 0, error)
  assert.match(output, /Gateway: none\nProfile: unavailable\nModel: unavailable\nSession: Hermes Thin/)
  assert.match(output, /\.project\s+List remote projects/)
  assert.match(output, /Activity off\.[\s\S]*Activity on\./)
  assert.doesNotMatch(output, /Project:/)
})
