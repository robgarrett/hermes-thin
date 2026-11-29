import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { parseArgs } from '../dist/cli.js'
import { loadColors, loadHistoryOnResume } from '../dist/colors.js'

test('parses startup overrides and rejects ambiguous or invalid arguments', () => {
  const args = parseArgs(['--acp', '--gateway=home', '--profile=', '--session', 'My session', '--configPath', './client-state'])
  assert.equal(args.acp, true)
  assert.equal(args.gateway, 'home')
  assert.equal(args.profile, '')
  assert.equal(args.sessionName, 'My session')
  assert.equal(args.configPath, resolve('client-state'))
  assert.equal(parseArgs([]).sessionName, 'Hermes Thin')
  assert.equal(parseArgs(['--restoreProfile', 'work']).legacyRestore, true)
  for (const bad of [['--session'], ['--session', 'a', '--session', 'b'], ['--gateway', 'a', '--gateway', 'b'], ['--unknown']]) {
    assert.throws(() => parseArgs(bad))
  }
})

test('history and colors use defaults, validate overrides, and honor no-color output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const colors = await loadColors(dir, true)
  assert.equal(await loadHistoryOnResume(dir), true)
  assert.match(colors.gatewayStatus('gateway'), /\x1b\[32m/)
  const generated = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))
  assert.equal(generated.showHistoryOnResume, true)
  await writeFile(join(dir, 'config.json'), JSON.stringify({ showHistoryOnResume: false, colors: { gatewayStatus: 'red', modelStatus: 'none', projectStatus: 'magenta' } }))
  const selected = await loadColors(dir, true)
  assert.equal(await loadHistoryOnResume(dir), false)
  assert.equal(selected.gatewayStatus('gateway'), '\x1b[31mgateway\x1b[39m')
  assert.equal(selected.modelStatus('model'), 'model')
  assert.equal(selected.projectStatus('project'), '\x1b[35mproject\x1b[39m')
  assert.equal((await loadColors(dir, false)).projectStatus('project'), 'project')
  assert.equal((await loadColors(dir, false)).gatewayStatus('gateway'), 'gateway')
  await writeFile(join(dir, 'config.json'), JSON.stringify({ showHistoryOnResume: 'false' }))
  await assert.rejects(loadHistoryOnResume(dir), /Invalid showHistoryOnResume/)
  await writeFile(join(dir, 'config.json'), JSON.stringify({ colors: { modelStatus: 'wrong' } }))
  await assert.rejects(loadColors(dir, true), /Invalid color/)
})
