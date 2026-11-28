import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadColors } from '../dist/colors.js'
import { createMarkdownRenderer } from '../dist/markdown.js'

test('renders Markdown with configurable colors and readable plain output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-markdown-'))
  try {
    await writeFile(join(dir, 'config.json'), JSON.stringify({ colors: { heading1: 'red', markdownCode: 'green' } }))
    const input = '# Title\n\n**bold** and [site](https://example.com)\n\n```js\nconst x = 1\n```'
    const output = createMarkdownRenderer(await loadColors(dir, true), true)(input)
    assert.match(output, /\x1b\[31mTitle/)
    assert.match(output, /\x1b\[32mconst x = 1/)
    assert.match(output, /https:\/\/example\.com/)
    assert.match(output, /\x1b\]8;;https:\/\/example\.com\//)
    const plain = createMarkdownRenderer(await loadColors(dir, false), false)(input)
    assert.doesNotMatch(plain, /\x1b/)
    assert.match(plain, /Title/)
    assert.match(plain, /bold/)
    assert.doesNotMatch(plain, /```|\*\*bold\*\*/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
