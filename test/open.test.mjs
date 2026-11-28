import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { downloadRemoteFile, readRemoteText, webUrl } from '../dist/open.js'

test('reads remote text with profile, session, and authentication', async () => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, '/api/fs/read-text')
    assert.equal(url.searchParams.get('path'), '/workspace/my file.txt')
    assert.equal(url.searchParams.get('profile'), 'work')
    assert.equal(url.searchParams.get('session_id'), 'session-1')
    assert.equal(request.headers.authorization, 'Bearer test')
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ text: 'hello\u001b[31m world', truncated: true, binary: false }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    const result = await readRemoteText(`http://127.0.0.1:${address.port}`, '/workspace/my file.txt', { Authorization: 'Bearer test' }, 'work', 'session-1')
    assert.deepEqual(result, { text: 'hello world', truncated: true })
    assert.throws(() => webUrl('file:///tmp/example'), /HTTP or HTTPS/)
    assert.throws(() => webUrl('https://user:pass@example.com'), /credentials/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('downloads remote binary files without replacing local files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-download-'))
  const data = Buffer.from([0, 1, 2, 255, 128])
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, '/api/fs/download')
    assert.equal(url.searchParams.get('path'), '/workspace/image.png')
    assert.equal(url.searchParams.get('profile'), 'work')
    assert.equal(url.searchParams.get('session_id'), 'session-1')
    assert.equal(request.headers['x-hermes-session-token'], 'token')
    response.end(data)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const target = join(dir, 'image.png')
    const gateway = `http://127.0.0.1:${server.address().port}`
    const headers = { 'X-Hermes-Session-Token': 'token' }
    assert.equal(await downloadRemoteFile(gateway, 'MEDIA:/workspace/image.png', target, headers, 'work', 'session-1'), target)
    assert.deepEqual(await readFile(target), data)
    await writeFile(target, 'keep')
    await assert.rejects(downloadRemoteFile(gateway, '/workspace/image.png', target, headers, 'work', 'session-1'), /already exists/)
    assert.equal(await readFile(target, 'utf8'), 'keep')
    assert.deepEqual(await readdir(dir), ['image.png'])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('falls back to the gateway media route after a download 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-media-'))
  const paths = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    paths.push(url.pathname)
    assert.equal(url.searchParams.get('path'), '/opt/data/cache/generated/images/example.png')
    if (url.pathname === '/api/fs/download') { response.writeHead(404).end(); return }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ data_url: 'data:image/png;base64,AAEC/w==' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const target = join(dir, 'example.png')
    await downloadRemoteFile(`http://127.0.0.1:${server.address().port}`, '/opt/data/cache/generated/images/example.png', target, {})
    assert.deepEqual(await readFile(target), Buffer.from([0, 1, 2, 255]))
    assert.deepEqual(paths, ['/api/fs/download', '/api/media'])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
