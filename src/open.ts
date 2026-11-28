import { spawn } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { createWriteStream } from 'node:fs'
import { link, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export function webUrl(input: string): string {
  if (/[\p{Cc}\s]/u.test(input)) throw new Error('Enter a valid HTTP or HTTPS URL.')
  let url: URL
  try { url = new URL(input) } catch { throw new Error('Enter a valid HTTP or HTTPS URL.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Enter an HTTP or HTTPS URL without credentials.')
  return url.href
}

export async function openUrl(input: string): Promise<void> {
  const url = webUrl(input)
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

export async function readRemoteText(baseUrl: string, path: string, headers: Record<string, string>, profile?: string, sessionId?: string): Promise<{ text: string; truncated: boolean }> {
  const url = new URL(`${baseUrl}/api/fs/read-text`)
  url.searchParams.set('path', path)
  if (profile) url.searchParams.set('profile', profile)
  if (sessionId) url.searchParams.set('session_id', sessionId)
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`Could not read remote file (HTTP ${response.status}).`)
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Gateway returned an empty file response.')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 2_000_000) { await reader.cancel(); throw new Error('Gateway file response is too large.') }
    chunks.push(value)
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!data || typeof data !== 'object' || !('text' in data) || typeof data.text !== 'string') throw new Error('Gateway returned an invalid file response.')
  if ('binary' in data && data.binary === true) throw new Error('This file is binary; text preview is unavailable.')
  return { text: stripVTControlCharacters(data.text).replace(/\p{Cc}/gu, char => char === '\n' || char === '\r' || char === '\t' ? char : ''),
    truncated: 'truncated' in data && data.truncated === true }
}

export async function downloadRemoteFile(baseUrl: string, remotePath: string, destination: string | undefined,
  headers: Record<string, string>, profile?: string, sessionId?: string): Promise<string> {
  const path = remotePath.replace(/^MEDIA:/i, '').trim()
  const filename = basename(path.replace(/\\/g, '/'))
  if (!path || !filename || filename === '.' || filename === '..' || /\p{Cc}/u.test(filename)) throw new Error('Enter a valid remote file path.')
  const target = resolve(destination ?? filename)
  const url = new URL(`${baseUrl}/api/fs/download`)
  url.searchParams.set('path', path)
  if (profile) url.searchParams.set('profile', profile)
  if (sessionId) url.searchParams.set('session_id', sessionId)
  let response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(300_000) })
  let dataUrl = false
  const attempted = [`/api/fs/download: ${response.status}`]
  if (response.status === 404) {
    const fallbacks = [...(/\.(png|jpe?g|gif|webp|bmp)$/i.test(path) ? ['/api/media'] : []), '/api/files/download', '/api/files/read']
    for (const route of fallbacks) {
      await response.body?.cancel()
      const fallback = new URL(`${baseUrl}${route}`)
      fallback.searchParams.set('path', path)
      response = await fetch(fallback, { headers, redirect: 'error', signal: AbortSignal.timeout(300_000) })
      attempted.push(`${route}: ${response.status}`)
      if (response.ok) { dataUrl = route === '/api/media' || route === '/api/files/read'; break }
      if (![403, 404, 405, 415].includes(response.status)) break
    }
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Could not download remote file (${attempted.join(', ')}). Check that the file exists and is accessible to the gateway.`)
  }
  if (!response.body) throw new Error('Gateway returned an empty download response.')
  const temp = join(dirname(target), `.hermes-download-${randomUUID()}.tmp`)
  try {
    if (dataUrl) {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > 140_000_000) { await reader.cancel(); throw new Error('Gateway file response is too large.') }
        chunks.push(value)
      }
      const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const encoded = result && typeof result === 'object' && 'data_url' in result && typeof result.data_url === 'string' ? result.data_url : ''
      const match = /^data:[^,;]*;base64,([A-Za-z0-9+/]*={0,2})$/.exec(encoded)
      if (!match || match[1].length % 4 !== 0) throw new Error('Gateway returned an invalid file response.')
      const { writeFile } = await import('node:fs/promises')
      await writeFile(temp, Buffer.from(match[1], 'base64'), { flag: 'wx', mode: 0o600 })
    } else {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(temp, { flags: 'wx', mode: 0o600 }))
    }
    await link(temp, target)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw new Error(`Local file already exists: ${target}`, { cause: error })
    throw error
  } finally {
    await rm(temp, { force: true })
  }
  return target
}

export async function remoteFileLink(baseUrl: string, remotePath: string, headers: Record<string, string>, profile?: string, sessionId?: string): Promise<string> {
  const path = remotePath.replace(/^MEDIA:/i, '').trim()
  if (!path || /\p{Cc}/u.test(path)) throw new Error('Enter a valid remote file path.')
  const params = { route: 'download', path, ...(profile ? { profile } : {}), ...(sessionId ? { session_id: sessionId } : {}) }
  const response = await fetch(`${baseUrl}/api/files/ticket`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(params), redirect: 'error', signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) throw new Error(`Could not create browser link (HTTP ${response.status}).`)
  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || !('ticket' in data) || typeof data.ticket !== 'string' || !data.ticket) {
    throw new Error('Gateway returned an invalid file ticket.')
  }
  const url = new URL(`${baseUrl}/api/fs/download`)
  url.searchParams.set('path', path)
  if (profile) url.searchParams.set('profile', profile)
  if (sessionId) url.searchParams.set('session_id', sessionId)
  url.searchParams.set('ticket', data.ticket)
  return url.href
}

export function terminalLink(url: string, label: string): string {
  return `\x1b]8;;${webUrl(url)}\x1b\\${stripVTControlCharacters(label).replace(/\p{Cc}/gu, '')}\x1b]8;;\x1b\\`
}
