import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPasteInput } from '../dist/paste.js'

test('bracketed multiline paste is one editable input and expands without losing text', async () => {
  const { stream, expand } = createPasteInput()
  let output = ''
  stream.on('data', chunk => { output += chunk.toString() })
  stream.write('before \x1b[20')
  stream.write('0~first\r\nsecond\x03')
  stream.write('\x1b[201')
  stream.end('~ after\n')
  await new Promise(resolve => stream.on('end', resolve))
  assert.doesNotMatch(output, /first|second/)
  assert.equal(expand(output), 'before first\nsecond after\n')
})
