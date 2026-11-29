import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

/** Tokens are associated with the gateway that issued them; expiry is in Unix seconds. */
export type NativeAuth = {
  gatewayUrl: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  provider: string
}

function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl}${path}`
}

/** Make a bounded gateway request and reject HTTP failures before parsing its JSON body. */
async function responseJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`Gateway request failed (HTTP ${response.status}): ${new URL(url).pathname}`)
  return response.json()
}

/** Validate the gateway token response before storing or using its fields. */
function parseTokens(body: unknown, gatewayUrl: string): NativeAuth {
  if (typeof body !== 'object' || body === null || !('access_token' in body) ||
      typeof body.access_token !== 'string' || !body.access_token ||
      !('refresh_token' in body) || typeof body.refresh_token !== 'string' ||
      !('expires_at' in body) || typeof body.expires_at !== 'number' ||
      !('provider' in body) || typeof body.provider !== 'string') {
    throw new Error('Gateway returned an invalid native token response.')
  }
  return {
    gatewayUrl,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: body.expires_at,
    provider: body.provider
  }
}

/** Discover the gateway-supported sign-in flow instead of assuming an OAuth provider. */
export async function detectSignIn(gatewayUrl: string, hasSessionToken: boolean): Promise<'browser' | 'token'> {
  const status = await responseJson(endpoint(gatewayUrl, '/api/status'))
  if (typeof status !== 'object' || status === null) throw new Error('Gateway returned an invalid status response.')
  const flows = 'auth_flows' in status ? status.auth_flows : undefined
  if (Array.isArray(flows) && flows.includes('native_pkce')) return 'browser'

  const providers = 'auth_providers' in status ? status.auth_providers : undefined
  if (hasSessionToken && ((Array.isArray(providers) && providers.includes('session-token')) ||
      ('auth_required' in status && status.auth_required === false))) return 'token'

  throw new Error('This gateway does not offer a supported sign-in flow. Native browser sign-in requires native_pkce; session-token login requires a configured token provider.')
}

/** Start the platform browser opener without tying its lifetime to the CLI. */
async function openBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/** Listen only on loopback for the browser redirect and verify the one-time state value. */
async function callbackListener(expectedState: string): Promise<{
  redirectUri: string
  code: Promise<string>
  close: () => void
}> {
  let resolveCode!: (code: string) => void
  let rejectCode!: (error: Error) => void
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject })
  void code.catch(() => undefined)
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      response.writeHead(404).end()
      return
    }
    const error = url.searchParams.get('error')
    const state = url.searchParams.get('state')
    const authCode = url.searchParams.get('code')
    // The callback must match this login attempt; an unrelated or incomplete redirect is rejected.
    if (error || state !== expectedState || !authCode) {
      response.writeHead(400, { 'Content-Type': 'text/plain' }).end('Sign-in failed. Return to Hermes Thin.')
      rejectCode(new Error(error ? `Gateway sign-in failed: ${error}` : 'Invalid sign-in callback.'))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/plain' }).end('Sign-in complete. Return to Hermes Thin.')
    resolveCode(authCode)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
  } catch (error) {
    server.close()
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not start callback listener.')
  return { redirectUri: `http://127.0.0.1:${address.port}/callback`, code, close: () => server.close() }
}

/** Perform the native PKCE authorization flow and exchange its one-time code for tokens. */
export async function browserLogin(gatewayUrl: string): Promise<NativeAuth> {
  // Keep the verifier in this process; only its SHA-256 challenge goes to the browser.
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
  const state = randomBytes(24).toString('base64url')
  const callback = await callbackListener(state)
  const authorizeUrl = new URL(endpoint(gatewayUrl, '/auth/native/authorize'))
  authorizeUrl.searchParams.set('code_challenge', challenge)
  authorizeUrl.searchParams.set('code_challenge_method', 'S256')
  authorizeUrl.searchParams.set('redirect_uri', callback.redirectUri)
  authorizeUrl.searchParams.set('state', state)

  try {
    process.stdout.write('Opening browser for gateway sign-in...\n')
    try {
      await openBrowser(authorizeUrl.href)
    } catch {
      process.stdout.write(`Open this URL in a browser on this machine:\n${authorizeUrl.href}\n`)
    }
    // The listener is always closed, including when the browser is never completed.
    let timeout: ReturnType<typeof setTimeout> | undefined
    const authCode = await Promise.race([
      callback.code,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Sign-in timed out.')), 300_000) })
    ]).finally(() => clearTimeout(timeout))
    return parseTokens(await responseJson(endpoint(gatewayUrl, '/auth/native/token'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: authCode, code_verifier: verifier })
    }), gatewayUrl)
  } finally {
    callback.close()
  }
}

/** Exchange a refresh token for a fresh gateway token set. */
export async function refreshNativeAuth(auth: NativeAuth): Promise<NativeAuth> {
  return parseTokens(await responseJson(endpoint(auth.gatewayUrl, '/auth/native/refresh'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: auth.refreshToken, provider: auth.provider })
  }), auth.gatewayUrl)
}

/** Check that a saved or newly issued access token is accepted by its gateway. */
export async function verifyNativeAuth(auth: NativeAuth): Promise<void> {
  await responseJson(endpoint(auth.gatewayUrl, '/api/auth/me'), {
    headers: { Authorization: `Bearer ${auth.accessToken}` }
  })
}
