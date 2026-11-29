import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { browserLogin, detectSignIn, refreshNativeAuth, verifyNativeAuth } from '../dist/auth.js'

const gateway = 'https://gateway.invalid'
const tokens = { access_token: 'new-access', refresh_token: 'new-refresh', expires_at: 12345, provider: 'github' }
const saved = { gatewayUrl: gateway, accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1, provider: 'github' }

// These tests replace fetch completely: no authentication request can reach a real server.
test('discovers supported browser and token sign-in and rejects unsupported flows', async t => {
  let status = { auth_flows: ['native_pkce'], auth_providers: ['session-token'] }
  t.mock.method(globalThis, 'fetch', async () => Response.json(status))
  assert.equal(await detectSignIn(gateway, true), 'browser')
  status = { auth_providers: ['session-token'] }
  assert.equal(await detectSignIn(gateway, true), 'token')
  await assert.rejects(detectSignIn(gateway, false), /supported sign-in flow/)
  status = { auth_required: false }
  assert.equal(await detectSignIn(gateway, true), 'token')
  status = null
  await assert.rejects(detectSignIn(gateway, true), /invalid status/)
})

test('refreshes and validates browser credentials without leaking them into URLs', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return Response.json(tokens) })
  assert.deepEqual(await refreshNativeAuth(saved), { gatewayUrl: gateway, accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 12345, provider: 'github' })
  assert.equal(calls[0].url, `${gateway}/auth/native/refresh`)
  assert.deepEqual(JSON.parse(calls[0].init.body), { refresh_token: 'old-refresh', provider: 'github' })
  await verifyNativeAuth(saved)
  assert.equal(calls[1].init.headers.Authorization, 'Bearer old-access')
})

test('reports rejected and malformed authentication responses', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 401 }))
  await assert.rejects(refreshNativeAuth(saved), /HTTP 401/)
  fetch.mock.mockImplementation(async () => Response.json({ access_token: 'incomplete' }))
  await assert.rejects(refreshNativeAuth(saved), /invalid native token/)
})

// A fake browser opener captures the PKCE URL; the callback stays on localhost.
test('browser PKCE exchanges a matching callback and rejects an invalid state', { timeout: 10000 }, async t => {
  if (process.platform === 'win32') return t.skip('Uses a shell-based browser stub')
  const dir = await mkdtemp(join(tmpdir(), 'hermes-auth-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const urlPath = join(dir, 'url')
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
  await writeFile(join(dir, opener), '#!/bin/sh\nprintf "%s" "$1" > "$HERMES_TEST_BROWSER_URL"\n', { mode: 0o755 })
  const previousPath = process.env.PATH, previousUrl = process.env.HERMES_TEST_BROWSER_URL
  process.env.PATH = `${dir}${delimiter}${previousPath}`
  process.env.HERMES_TEST_BROWSER_URL = urlPath
  t.after(() => { process.env.PATH = previousPath; if (previousUrl === undefined) delete process.env.HERMES_TEST_BROWSER_URL; else process.env.HERMES_TEST_BROWSER_URL = previousUrl })
  const realFetch = globalThis.fetch
  let exchanged
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init)
    exchanged = JSON.parse(init.body)
    return Response.json(tokens)
  })
  async function url() {
    for (let i = 0; i < 100; i++) { try { return new URL(await readFile(urlPath, 'utf8')) } catch { await new Promise(resolve => setTimeout(resolve, 20)) } }
    throw new Error('Fake browser did not receive the authorization URL')
  }
  const login = browserLogin(gateway)
  const authorization = await url()
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
  const callback = new URL(authorization.searchParams.get('redirect_uri'))
  callback.searchParams.set('state', authorization.searchParams.get('state'))
  callback.searchParams.set('code', 'one-time-code')
  assert.equal((await realFetch(callback)).status, 200)
  assert.equal((await login).accessToken, 'new-access')
  assert.equal(exchanged.code, 'one-time-code')
  assert.equal(createHash('sha256').update(exchanged.code_verifier, 'ascii').digest('base64url'), authorization.searchParams.get('code_challenge'))
  await rm(urlPath)
  const badLogin = browserLogin(gateway)
  const rejected = assert.rejects(badLogin, /Invalid sign-in callback/)
  const badAuth = await url()
  const badCallback = new URL(badAuth.searchParams.get('redirect_uri'))
  badCallback.searchParams.set('state', 'wrong-state')
  badCallback.searchParams.set('code', 'code')
  assert.equal((await realFetch(badCallback)).status, 400)
  await rejected
})
