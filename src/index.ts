#!/usr/bin/env node
import { clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { stdin, stdout, stderr } from 'node:process'
import { homedir } from 'node:os'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'
import { parseArgs } from './cli.js'
import { createStorage, gatewaySessionKey, type SavedGateway } from './storage.js'
import { browserLogin, detectSignIn, refreshNativeAuth, verifyNativeAuth, type NativeAuth } from './auth.js'
import { GatewayClient, type GatewayEvent, type ModelOptions } from './gateway.js'
import { loadColors, loadHistoryOnResume } from './colors.js'
import { createMarkdownRenderer } from './markdown.js'
import { createStatusReporter } from './status.js'
import { downloadRemoteFile, readRemoteText } from './open.js'
import { createPasteInput } from './paste.js'
import { attachFile, clipboardImage, localAttachmentPath, type Attachment } from './attachments.js'
import { runAcp } from './acp.js'
import { projectArguments } from './projects.js'

const dotCommands = new Set(['.help', '.login', '.logout', '.use', '.profile', '.session', '.model', '.activity', '.file', '.download', '.attach', '.attachments', '.detach', '.paste', '.exit', '.bye', '.quit', '.version', '.history', '.project', '.status'])
const colorEnabled = Boolean(stdout.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env))

/** Normalize saved gateway URLs and reject credentials or URL components the client cannot scope. */
function gatewayUrl(raw: string): string {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an http(s) gateway URL without credentials, query, or fragment.')
  }
  return url.href.replace(/\/+$/, '')
}

/** Confirm a session token against the gateway and report the identity provider when available. */
async function verifyToken(baseUrl: string, token: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { 'X-Hermes-Session-Token': token },
    signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const identity: unknown = await response.json()
  return typeof identity === 'object' && identity !== null && 'provider' in identity &&
    typeof identity.provider === 'string' ? identity.provider : 'unknown'
}

/** Resolve the supported .login forms to a unique local gateway name and normalized URL. */
function loginTarget(args: string[], gateways: SavedGateway[]): { name: string; url: string } {
  if (args.length === 1 && /^https?:\/\//i.test(args[0])) {
    const url = gatewayUrl(args[0])
    return { name: gateways.find(gateway => gateway.url === url)?.name ?? new URL(url).host.replace(/:/g, '_'), url }
  }
  if (args.length === 1) {
    const gateway = gateways.find(item => item.name.toLowerCase() === args[0].toLowerCase())
    if (gateway) return gateway
  }
  if (args.length === 2) return { name: args[0], url: gatewayUrl(args[1]) }
  throw new Error('Usage: .login <url> | .login <name> <url> | .login <saved-name>')
}

/** Prefer a gateway-specific environment token and fall back to the shared token. */
function tokenFor(name: string): string | undefined {
  const key = `HERMES_SESSION_TOKEN_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
  return process.env[key] ?? process.env.HERMES_SESSION_TOKEN
}

/** Initialize local state, attach to the selected gateway, and run the interactive command loop. */
async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    stdout.write('Usage: hermes-thin [--acp] [--gateway name] [--profile name] [--session "name"] [--configPath path]\n')
    return
  }
  if (options.acp) { await runAcp(options); return }
  const storage = createStorage(options.configPath)
  await storage.initialize()
  const colors = await loadColors(storage.dataDir, colorEnabled)
  const showHistoryOnResume = await loadHistoryOnResume(storage.dataDir)
  const renderMarkdown = createMarkdownRenderer(colors, colorEnabled)
  const statusReporter = createStatusReporter(stdout)
  function colorCommand(line: string): string {
    return line.replace(/^(\s*)(\.\S+)/, (match, leading: string, command: string) =>
      dotCommands.has(command) ? `${leading}${colors.command(command)}` : match)
  }
  let session = await storage.openSession(options.sessionName)
  let gateways = await storage.loadGateways()
  const auths = await storage.loadAuths()
  // Startup overrides select the requested gateway/profile before session lookup and resume.
  if (options.gateway || options.profile !== undefined) {
    const gateway = options.gateway
      ? gateways.find(item => item.name.toLowerCase() === options.gateway!.toLowerCase())
      : gateways.find(item => item.url === session.activeGateway) ?? (gateways.length === 1 ? gateways[0] : undefined)
    if (!gateway) throw new Error(options.gateway ? `Unknown gateway: ${options.gateway}` : 'Select a saved gateway with --gateway when specifying --profile.')
    if (options.profile !== undefined) {
      let profile = options.profile || undefined
      if (profile && !options.legacyRestore) {
        let auth = auths[gateway.url]
        if (gateway.mode === 'browser' && auth?.expiresAt && auth.expiresAt <= Date.now() / 1000 + 60) {
          auth = await refreshNativeAuth(auth)
          auths[gateway.url] = auth
          await storage.saveAuths(auths)
        }
        const connected = await GatewayClient.connect(gateway, auth, tokenFor(gateway.name))
        try {
          const profiles = await connected.profiles()
          const selected = profiles.find(item => item.name.toLowerCase() === profile!.toLowerCase())
          if (!selected) throw new Error(`Unknown profile: ${profile}`)
          const primary = profiles.find(item => item.isDefault) ?? profiles[0]
          profile = selected.name === primary?.name ? undefined : selected.name
        } finally { connected.close() }
      }
      gateway.profile = profile
      await storage.saveGateways(gateways)
    }
    session.activeGateway = gateway.url
    await storage.saveSession(session)
  }
  // Migrate older title mappings to their renamed local session records when possible.
  for (const [url, title] of Object.entries(session.gatewayTitles ?? {})) {
    if (!title || title === session.name || !session.gatewaySessions?.[url]) continue
    try {
      await storage.moveGatewaySession(session, title, url, title)
      session = await storage.openSession(options.sessionName)
    } catch (error) {
      stdout.write(`Could not move saved session to "${title}": ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  let activeUrl = session.activeGateway && gateways.some(gateway => gateway.url === session.activeGateway)
    ? session.activeGateway : gateways.length === 1 ? gateways[0].url : undefined
  // Runtime IDs and revisions are valid only for the currently attached WebSocket session.
  let client: GatewayClient | undefined
  let clientUrl: string | undefined
  let attachedSessionId: string | undefined
  let attachedStoredId: string | undefined
  let attachedRevision: number | undefined
  // Gateway/profile keys isolate conversations that share the same local session name.
  function activeSessionKey(): string | undefined {
    const gateway = gateways.find(item => item.url === activeUrl)
    return gateway ? gatewaySessionKey(gateway) : undefined
  }
  let promptName = session.gatewayTitles?.[activeSessionKey() ?? ''] ?? session.name
  let promptProject: string | undefined
  const terminalState: { current?: ReturnType<typeof createInterface> } = {}
  let titleUpdate = Promise.resolve()
  let showActivity = true
  let activeTurn: { client: GatewayClient; sessionId: string; profile?: string } | undefined
  let secretPrompt = false
  const attachmentQueues = new Map<string, Attachment[]>()
  // Pending attachments belong to a specific local session and gateway/profile combination.
  function queueKey(): string { return JSON.stringify([activeSessionKey(), session.name]) }
  function queueAttachment(item: Attachment, key = queueKey()): void {
    attachmentQueues.set(key, [...(attachmentQueues.get(key) ?? []), item])
  }

  /** Format the current remote project and session using their configurable colors. */
  function promptText(): string {
    return `${promptProject ? `${colors.projectStatus(promptProject)}/` : ''}${colors.sessionTitle(promptName)}>`
  }

  // Update both the visible prompt and the session Herdr would restore after a restart.
  function refreshPrompt(): void {
    promptName = session.gatewayTitles?.[activeSessionKey() ?? ''] ?? session.name
    terminalState.current?.setPrompt(promptText())
    const gateway = gateways.find(item => item.url === activeUrl)
    const entryPath = basename(__dirname) === 'dist' ? join(__dirname, 'index.js') : join(__dirname, '..', 'dist', 'index.js')
    statusReporter.setSession({ name: session.name, configPath: storage.dataDir, gateway: gateway?.name,
      profile: gateway?.profile, entryPath: existsSync(entryPath) ? entryPath : '' })
  }

  /** Serialize remote title changes and move only the matching gateway/profile session mapping. */
  function rememberTitle(sessionKey: string, rawTitle: string): Promise<void> {
    const title = rawTitle.replace(/\p{Cc}/gu, ' ').trim()
    if (!title) return Promise.resolve()
    // Event callbacks can overlap; chain their writes so an older title cannot race a newer one.
    titleUpdate = titleUpdate.catch(() => undefined).then(async () => {
      if (session.gatewayTitles?.[sessionKey] === title && (sessionKey !== activeSessionKey() || session.name === title)) return
      const updated = { ...session, gatewayTitles: { ...session.gatewayTitles, [sessionKey]: title } }
      const renaming = sessionKey === activeSessionKey() && session.name !== title
      session = renaming
        ? await storage.moveGatewaySession(updated, title, sessionKey, title)
        : updated
      if (!renaming) await storage.saveSession(session)
      if (sessionKey === activeSessionKey()) refreshPrompt()
    })
    return titleUpdate
  }

  // Commands that need a gateway share this check and provide a useful selection hint.
  function activeGateway(): SavedGateway {
    const gateway = gateways.find(item => item.url === activeUrl)
    if (!gateway) throw new Error(gateways.length ? 'Choose a gateway with .use <name>.' : 'Sign in with .login <url> first.')
    return gateway
  }

  // Discard connection-scoped IDs together with the socket so they cannot leak into another profile.
  function closeConnection(): void {
    client?.close()
    client = undefined
    clientUrl = undefined
    attachedSessionId = undefined
    attachedStoredId = undefined
    attachedRevision = undefined
    promptProject = undefined
  }

  /** Reuse a live connection or authenticate a new one for the current gateway and profile. */
  async function connection(): Promise<GatewayClient> {
    const gateway = activeGateway()
    if (clientUrl === gatewaySessionKey(gateway) && client?.open) return client
    closeConnection()
    let auth = auths[gateway.url]
    if (gateway.mode === 'browser' && auth?.expiresAt && auth.expiresAt <= Date.now() / 1000 + 60) {
      auth = await refreshNativeAuth(auth)
      auths[gateway.url] = auth
      await storage.saveAuths(auths)
    }
    const next = await GatewayClient.connect(gateway, auth, tokenFor(gateway.name))
    next.onServerRequest(answerGatewayRequest)
    // The socket preserves request order. Do not block older gateways that ignore this method.
    void next.request('client.capabilities', { server_requests: true }, 2000).catch(() => undefined)
    // Ignore events from old sockets or other sessions when tracking remote title changes.
    next.onEvent(event => {
      if (client !== next) return
      if (event.type !== 'session.title' && event.type !== 'session.info') return
      const eventId = event.session_id ?? event.payload?.session_id
      if (eventId !== attachedSessionId && eventId !== attachedStoredId) return
      const title = event.payload?.title
      if (typeof title === 'string') void rememberTitle(gatewaySessionKey(gateway), title).catch(error => {
        stdout.write(`Could not save remote session title: ${error instanceof Error ? error.message : String(error)}\n`)
      })
    })
    client = next
    clientUrl = gatewaySessionKey(gateway)
    return next
  }

  // HTTP file operations use the same gateway credential as chat, refreshing browser tokens as needed.
  async function fileHeaders(gateway: SavedGateway): Promise<Record<string, string>> {
    if (gateway.mode === 'token') {
      const token = tokenFor(gateway.name)
      if (!token) throw new Error(`Session token missing for ${gateway.name}.`)
      return { 'X-Hermes-Session-Token': token }
    }
    let auth = auths[gateway.url]
    if (!auth) throw new Error(`Sign in to ${gateway.name} with .login ${gateway.name}.`)
    if (auth.expiresAt <= Date.now() / 1000 + 60) {
      auth = await refreshNativeAuth(auth)
      auths[gateway.url] = auth
      await storage.saveAuths(auths)
    }
    return { Authorization: `Bearer ${auth.accessToken}` }
  }

  /** Attach the current local name to a gateway runtime and persist any new durable ID. */
  async function remoteSession(gateway: SavedGateway, connected: GatewayClient): Promise<string> {
    const key = gatewaySessionKey(gateway)
    const saved = session.gatewaySessions?.[key]
    if (saved && attachedStoredId === saved && attachedSessionId) return attachedSessionId
    // A reconnect can return a new runtime ID even when the durable conversation stays the same.
    const remote = await connected.session(saved, session.name, false, session.gatewayProjectCwds?.[key])
    attachedSessionId = remote.sessionId
    attachedStoredId = remote.storedId
    attachedRevision = remote.revision
    if (remote.storedId !== saved) {
      session.gatewaySessions = { ...session.gatewaySessions, [key]: remote.storedId }
      await storage.saveSession(session)
    }
    if (remote.replacedMissing && session.gatewayTitles?.[key]) {
      delete session.gatewayTitles[key]
      await storage.saveSession(session)
      refreshPrompt()
    }
    const title = remote.title ?? (remote.resumed ? await connected.sessionTitle(remote.sessionId).catch(() => undefined) : undefined)
    if (title) await rememberTitle(key, title)
    if (remote.replacedMissing) {
      stdout.write('The previously saved gateway session could not be found. Started a new conversation.\n')
    } else if (remote.resumed) {
      stdout.write(`Resumed Hermes session (${remote.messageCount} messages).\n`)
      if (showHistoryOnResume && stdin.isTTY && remote.messageCount) {
        try {
          let displayed = false
          for (const row of await connected.history(remote.sessionId)) {
            const content = typeof row.content === 'string' ? row.content : typeof row.text === 'string' ? row.text : ''
            if (content && (row.role === 'user' || row.role === 'assistant')) { stdout.write(`\n${String(row.role)}:\n${renderMarkdown(content)}\n`); displayed = true }
          }
          if (displayed) stdout.write('\n')
        } catch (error) { stdout.write(`Could not load conversation history: ${error instanceof Error ? error.message : String(error)}\n`) }
      }
    }
    return remote.sessionId
  }

  /** Display the active gateway, profile, and model without preventing startup if lookup fails. */
  async function showSelection(): Promise<void> {
    const gateway = gateways.find(item => item.url === activeUrl)
    if (!gateway) {
      stdout.write(`Gateway: ${colors.gatewayStatus('none')}\nProfile: ${colors.profileStatus('unavailable')}\nModel: ${colors.modelStatus('unavailable')}\n`)
      if (gateways.length) stdout.write(`Saved gateways: ${gateways.map(item => item.name).join(', ')}. Use .use <name> to select one.\n`)
      return
    }
    stdout.write(`Gateway: ${colors.gatewayStatus(gateway.name)}\n`)
    try {
      const connected = await connection()
      const saved = session.gatewaySessions?.[gatewaySessionKey(gateway)]
      const id = saved ? await remoteSession(gateway, connected) : undefined
      const selection = await connected.currentSelection(id)
      stdout.write(`Profile: ${colors.profileStatus(selection.profile ?? gateway.profile ?? 'unknown')}\n`)
      stdout.write(`Model: ${colors.modelStatus(selection.model ? `${selection.provider ? `${selection.provider}:` : ''}${selection.model}` : 'unknown')}\n`)
    } catch (error) {
      stdout.write(`Profile: ${colors.profileStatus(gateway.profile ?? 'unknown')}\nModel: ${colors.modelStatus('unavailable')}\n`)
      stdout.write(`Could not get gateway selection: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  /** Show the selected conversation and its gateway-resolved project alongside its model. */
  async function showStatus(): Promise<void> {
    await showSelection()
    stdout.write(`Session: ${colors.sessionTitle(promptName)}\n`)
    // Use the current remote workspace instead of potentially stale local project hints.
    if (client?.open && attachedSessionId) {
      try {
        const project = await client.sessionProject(attachedSessionId, attachedStoredId)
        promptProject = project?.name.replace(/\p{Cc}/gu, ' ').trim() || undefined
        refreshPrompt()
        if (promptProject) stdout.write(`Project: ${colors.projectStatus(promptProject)}\n`)
      } catch (error) {
        stdout.write(`Project: unavailable (${error instanceof Error ? error.message : String(error)})\n`)
      }
    }
  }

  // Switching gateways or profiles selects the shared default name in that new scope.
  async function selectDefaultSession(): Promise<void> {
    await titleUpdate.catch(() => undefined)
    closeConnection()
    session = await storage.openSession('Hermes Thin')
    session.activeGateway = activeUrl
    await storage.saveSession(session)
    refreshPrompt()
  }

  // Resolve a model by name or provider-qualified name and reject ambiguous selections.
  function chooseModel(options: ModelOptions, args: string[]): { provider: string; model: string } {
    const requested = args.join(' ')
    const choices = options.providers.flatMap(provider => (provider.models ?? []).map(model => ({ provider: provider.slug, model })))
    const matches = choices.filter(choice => choice.model === requested ||
      `${choice.provider}:${choice.model}` === requested ||
      (args.length > 1 && choice.provider === args[0] && choice.model === args.slice(1).join(' ')))
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) throw new Error(`Model is available from multiple providers. Use .model <provider>:${requested}.`)
    throw new Error(`Unknown model: ${requested}. Use .model <provider>:<model> with an available model.`)
  }

  /** Reattach after a dropped socket without ever replaying a possibly admitted prompt. */
  async function recoverTurn(storedId: string | undefined): Promise<void> {
    if (!storedId) { stdout.write('The prompt outcome is unknown; no durable session ID was available.\n'); return }
    stdout.write('Connection lost. Reconnecting without resending your message...\n')
    let last: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 500 * 2 ** (attempt - 1)))
      try {
        const next = await connection()
        const resumed = await next.session(storedId, session.name, true)
        attachedSessionId = resumed.sessionId; attachedStoredId = resumed.storedId; attachedRevision = resumed.revision
        stdout.write('Reconnected to the same Hermes session.\n')
        const inflight = resumed.inflight
        if (inflight) {
          if (typeof inflight.assistant === 'string' && inflight.assistant) stdout.write(`${renderMarkdown(inflight.assistant)}\n`)
          stdout.write(inflight.streaming === true ? 'Hermes is still working. Use .history to check the result.\n' : 'The last turn did not finish normally; use .history to inspect it.\n')
        } else {
          stdout.write('The prompt outcome could not be confirmed. Use .history before deciding whether to resend.\n')
        }
        return
      } catch (error) { last = error; closeConnection() }
    }
    stdout.write(`Reconnection failed: ${last instanceof Error ? last.message : String(last)}. The prompt outcome is unknown; it was not resent.\n`)
  }

  /** Stage queued attachments, submit a prompt, and render activity and the completed response. */
  async function sendChat(connected: GatewayClient, id: string, text: string, key = queueKey()): Promise<void> {
    const queued = attachmentQueues.get(key) ?? []
    const staged = await connected.stageAttachments(id, queued)
    const submitText = [text, ...staged.refs].filter(Boolean).join('\n')
    let cleared = false
    // Retain attachments on upload/admission failure; remove them once the gateway accepts the turn.
    function clearSubmitted(): void {
      if (cleared) return
      cleared = true
      const remaining = (attachmentQueues.get(key) ?? []).filter(item => !queued.includes(item))
      if (remaining.length) attachmentQueues.set(key, remaining)
      else attachmentQueues.delete(key)
    }
    let streamed = false
    let answer = ''
    let openLine = false
    let streamKind = ''
    let reasoning = ''
    function lineBreak(): void {
      if (openLine) stdout.write('\n')
      openLine = false
      streamKind = ''
    }
    // Stream reasoning separately from the buffered answer and avoid duplicating completed reasoning.
    function activity(event: GatewayEvent): void {
      if (!showActivity) return
      const payload = event.payload ?? {}
      const value = (key: string): string => typeof payload[key] === 'string' ? payload[key] as string : ''
      if (event.type === 'reasoning.delta' || event.type === 'thinking.delta' || event.type === 'subagent.thinking') {
        const content = value('text')
        if (!content) return
        if (event.type === 'reasoning.delta') reasoning += content
        if (streamKind !== event.type) {
          lineBreak()
          stdout.write(colors.activity(`[${event.type === 'reasoning.delta' ? 'Reasoning' : event.type === 'thinking.delta' ? 'Thinking' : 'Subagent thinking'}] `))
          streamKind = event.type
        }
        stdout.write(colors.activity(content))
        openLine = !content.endsWith('\n')
        return
      }
      if (event.type === 'reasoning.available') {
        const content = value('text')
        if (!content || content === reasoning) return
        lineBreak()
        stdout.write(`${colors.activity(`[Reasoning] ${content}`)}\n`)
        return
      }
      lineBreak()
      const details = Object.entries(payload).filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' | ')
      stdout.write(`${colors.activity(`[${event.type}]${details ? ` ${details}` : ''}`)}\n`)
    }
    activeTurn = { client: connected, sessionId: id, profile: activeGateway().profile }
    try {
      // Buffer response deltas until completion so multi-line Markdown can be rendered consistently.
      const response = await connected.submit(id, submitText, delta => {
        answer += delta
        streamed = true
      }, activity, staged.images, clearSubmitted)
      if (!streamed && response.text) answer = response.text
      lineBreak()
      if (answer) stdout.write(`${renderMarkdown(answer)}\n`)
      if (response.error) throw new Error(`Gateway error: ${response.error}`)
      else if (response.status && response.status !== 'complete') stdout.write(`Gateway status: ${response.status}\n`)
    } catch (error) {
      lineBreak()
      if (answer) stdout.write(`${renderMarkdown(answer)}\n`)
      if (!connected.open) { await recoverTurn(attachedStoredId); return }
      throw error
    } finally { activeTurn = undefined }
  }

  /** Execute gateway slash commands, expanding aliases and handling send/skill directives. */
  async function runSlash(connected: GatewayClient, id: string, input: string): Promise<void> {
    let command = input
    // Guard both explicit alias cycles and long alias chains from blocking the input loop.
    const seen = new Set<string>()
    for (let depth = 0; depth < 8; depth++) {
      if (seen.has(command)) throw new Error(`Slash command alias loop: ${command}`)
      seen.add(command)
      const result = await connected.slash(id, command)
      if (result.warning) stdout.write(`Warning: ${result.warning}\n`)
      if (result.notice) stdout.write(`${result.notice}\n`)
      switch (result.type) {
        case 'alias': {
          if (!result.target) throw new Error('Gateway returned an alias without a target.')
          const args = /^\/[^\s/]+(\s+[\s\S]*)?$/.exec(command)?.[1] ?? ''
          command = `/${result.target.replace(/^\//, '')}${args}`
          continue
        }
        case 'send':
        case 'skill':
          if (!result.message?.trim()) throw new Error('Gateway returned an empty command message.')
          await sendChat(connected, id, result.message)
          return
        case 'prefill':
          if (result.message) stdout.write(`Draft: ${result.message}\n`)
          return
        case 'exec':
        case 'plugin':
        case undefined:
          stdout.write(`${result.output || '(no output)'}\n`)
          return
        default:
          throw new Error(`Unsupported slash command result: ${String(result.type)}`)
      }
    }
    throw new Error('Too many slash command aliases.')
  }

  // Production builds record their version/year; development runs fall back to package metadata.
  let buildInfo: { version: string; year: number }
  try {
    buildInfo = JSON.parse(await readFile(join(__dirname, 'build-info.json'), 'utf8')) as typeof buildInfo
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
    const packageInfo = JSON.parse(await readFile(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }
    buildInfo = { version: packageInfo.version, year: new Date().getFullYear() }
  }
  function showHeader(): void {
    const banner = session.name === 'Hermes Thin' ? 'Hermes Thin' : `Hermes Thin — ${session.name}`
    stdout.write(`${banner}\nVersion ${buildInfo.version} (c) ${buildInfo.year} Rob Garrett\nType .help for commands.\n\n`)
  }
  showHeader()
  await showStatus()
  // Enable bracketed paste only for interactive terminals; piped input remains ordinary line input.
  const pasteInput = stdin.isTTY ? createPasteInput() : undefined
  const inputStream = pasteInput?.stream ?? stdin
  if (pasteInput) {
    const ttyInput = pasteInput.stream as typeof pasteInput.stream & { isTTY: boolean; setRawMode: (mode: boolean) => void }
    ttyInput.isTTY = true
    ttyInput.setRawMode = mode => { stdin.setRawMode(mode) }
    stdin.pipe(ttyInput)
    stdout.write('\x1b[?2004h')
  }
  const terminal = createInterface({
    input: inputStream, output: stdout, terminal: stdin.isTTY,
    completer: (line: string): [string[], string] => /^\.[^\s]*$/.test(line)
      ? [[...dotCommands].filter(command => command.startsWith(line)).sort(), line] : [[], line]
  })
  /** Read a gateway question using the existing readline editor without echoing credentials. */
  async function ask(question: string, signal: AbortSignal, secret = false): Promise<string> {
    if (signal.aborted) throw new Error('Gateway request withdrawn.')
    const mutable = terminal as unknown as { _writeToOutput: (text: string) => void; history: string[] }
    const original = mutable._writeToOutput
    if (secret) { secretPrompt = true; mutable._writeToOutput = () => undefined; stdout.write(question) }
    try {
      return await new Promise<string>((resolve, reject) => {
        const abort = (): void => reject(new Error('Gateway request withdrawn.'))
        signal.addEventListener('abort', abort, { once: true })
        terminal.question(secret ? '' : question, { signal }, answer => {
          signal.removeEventListener('abort', abort)
          if (secret && mutable.history[0] === answer) mutable.history.shift()
          resolve(answer)
        })
      })
    } finally { if (secret) { mutable._writeToOutput = original; secretPrompt = false; stdout.write('\n') } }
  }

  /** Translate gateway questions to explicit terminal responses, never approving by default. */
  async function answerGatewayRequest(method: string, request: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (!stdin.isTTY) throw new Error('Gateway questions require an interactive terminal.')
    if (method === 'approval') {
      const choices = Array.isArray(request.choices) && request.choices.length ? request.choices.filter((v): v is string => typeof v === 'string' && ['once', 'session', 'always', 'deny'].includes(v)) : ['once', 'deny']
      stdout.write(`\nApproval requested: ${String(request.description ?? '')}\n${String(request.command ?? request.path ?? request.host ?? '')}\n`)
      const choice = (await ask(`Choose ${choices.join('/')} [deny]: `, signal)).trim().toLowerCase()
      return { choice: choices.includes(choice) ? choice : 'deny' }
    }
    if (method === 'clarify') {
      const questions = Array.isArray(request.questions) ? request.questions : undefined
      const askOne = async (q: Record<string, unknown>): Promise<string> => {
        const choices = Array.isArray(q.choices) ? ` (${q.choices.join(', ')})` : ''
        return ask(`\n${String(q.question ?? 'Question')}${choices}: `, signal)
      }
      if (!questions) return { answer: await askOne(request) }
      const answers: Record<string, string> = {}
      for (const q of questions) if (typeof q === 'object' && q !== null && typeof q.qid === 'string') answers[q.qid] = await askOne(q as Record<string, unknown>)
      return { answers }
    }
    if (['sudo', 'secret', 'vault.code', 'vault.unlock_prompt'].includes(method)) {
      const label = String(request.prompt ?? request.description ?? request.command ?? request.env_var ?? method)
      return { value: await ask(`\n${label}: `, signal, true) }
    }
    throw new Error(`Gateway request ${method} is not supported.`)
  }

  /** Steer only the currently running execution; never retry an ambiguous correction. */
  async function steerActiveTurn(text: string): Promise<void> {
    const turn = activeTurn
    if (!turn) return
    try {
      const info = await turn.client.request('session.info', { session_id: turn.sessionId, ...(turn.profile ? { profile: turn.profile } : {}) }) as Record<string, unknown>
      const generation = info.execution_generation ?? (typeof info.inflight === 'object' && info.inflight !== null ? (info.inflight as Record<string, unknown>).execution_generation : undefined)
      const result = await turn.client.request('session.steer', { session_id: turn.sessionId, text, ...(turn.profile ? { profile: turn.profile } : {}), ...(generation !== undefined ? { execution_generation: generation } : {}) })
      stdout.write(`\nSteer: ${JSON.stringify(result)}\n`)
    } catch (error) { stdout.write(`\nCould not steer: ${error instanceof Error ? error.message : String(error)}\n`) }
  }

  // Clipboard reads are asynchronous, so remember the destination scope before reading.
  inputStream.on('clipboard-image', () => {
    try { activeGateway() } catch (error) {
      stdout.write(`\n${error instanceof Error ? error.message : String(error)}\n`)
      terminal.prompt(true)
      return
    }
    const key = queueKey()
    void clipboardImage().then(item => {
      queueAttachment(item, key)
      stdout.write(`\nQueued attachment: ${item.name}\n`)
      terminal.prompt(true)
    }, error => {
      stdout.write(`\n${error instanceof Error ? error.message : String(error)}\n`)
      terminal.prompt(true)
    })
  })
  terminal.once('close', () => {
    if (pasteInput) { stdout.write('\x1b[?2004l'); stdin.unpipe(pasteInput.stream) }
    void statusReporter.close()
  })
  terminalState.current = terminal
  refreshPrompt()
  statusReporter.report('idle', promptName)
  // Repaint the editable line after keystrokes so recognized dot commands can be highlighted.
  if (stdin.isTTY && colorEnabled) {
    let closed = false
    terminal.once('close', () => { closed = true })
    inputStream.on('keypress', (_character, key: { name?: string }) => {
      if (key?.name === 'return' || key?.name === 'enter' || key?.name === 'escape') return
      queueMicrotask(() => {
        if (closed || secretPrompt) return
        const position = terminal.getCursorPos()
        const mutableTerminal = terminal as unknown as { cursor: number }
        const cursor = mutableTerminal.cursor
        mutableTerminal.cursor = terminal.line.length
        const end = terminal.getCursorPos()
        mutableTerminal.cursor = cursor
        if (position.rows) moveCursor(stdout, 0, -position.rows)
        cursorTo(stdout, 0)
        clearScreenDown(stdout)
        stdout.write(`${promptText()}${colorCommand(terminal.line)}`)
        if (end.rows !== position.rows) moveCursor(stdout, 0, position.rows - end.rows)
        cursorTo(stdout, position.cols)
      })
    })
  }
  if (stdin.isTTY) terminal.prompt()

  // Route lines entered during a running turn to steering rather than queueing a second chat.
  const lineQueue: string[] = []
  let wakeLine: (() => void) | undefined
  let ended = false
  terminal.on('line', line => {
    if (stdin.isTTY && activeTurn) {
      const text = line.trim()
      if (text) void steerActiveTurn(text)
    } else { lineQueue.push(line); wakeLine?.() }
  })
  terminal.on('close', () => { ended = true; wakeLine?.() })
  terminal.on('SIGINT', () => {
    if (activeTurn) void activeTurn.client.request('session.interrupt', { session_id: activeTurn.sessionId, ...(activeTurn.profile ? { profile: activeTurn.profile } : {}) })
      .then(() => stdout.write('\nInterrupt requested.\n'), error => stdout.write(`\nCould not interrupt: ${error instanceof Error ? error.message : String(error)}\n`))
    else terminal.close()
  })
  async function* lines(): AsyncGenerator<string> {
    while (!ended || lineQueue.length) {
      if (lineQueue.length) yield lineQueue.shift()!
      else await new Promise<void>(resolve => { wakeLine = resolve })
      wakeLine = undefined
    }
  }
  for await (const line of lines()) {
    const input = (pasteInput?.expand(line) ?? line).trim()
    const [command, ...args] = input.split(/\s+/)

    try {
      // Dot commands are local; unrecognized dot commands are never sent as chat messages.
      switch (command) {
        case '':
          break
        case '.help':
          stdout.write('.activity [on|off]      Toggle reasoning and tool activity\n.attach <local path>    Queue a file or image\n.attachments            List queued attachments\n.bye                    Exit\n.detach <number|all>    Remove queued attachments\n.download <path> [--to <local path>]  Download a remote file\n.exit                   Exit\n.file <path>            View a remote text file\n.help                   Show commands\n.history [text]         Show or search conversation history\n.login                  List saved gateways (* marks active)\n.login <url>            Add gateway using its host as the name\n.login <name> <url>     Add a named gateway\n.login <saved-name>     Reauthenticate a saved gateway\n.logout <name>          Forget one gateway\n.model                  List models (* marks active)\n.model <name>           Switch this session to a model\n.paste                  Queue a clipboard image\n.profile                List profiles (* marks active)\n.profile <name>         Select a profile\n.project                List remote projects\n.project create <name>  Create a project\n.project add-folder <project> <path>  Add a remote folder\n.project use <project>  Move this session to a project\n.quit                   Exit\n.session                List saved sessions on this gateway and profile\n.session <name>         Switch to or create a session\n.status                 Show current gateway, profile, model, session and project\n.use <name>             Select gateway for chat\n.version                Show the opening header\n/name [args]            Run a Hermes slash command\n'.split('\n').map(colorCommand).join('\n'))
          break
        case '.history': {
          const gateway = activeGateway()
          const connected = await connection()
          const id = await remoteSession(gateway, connected)
          const filter = input.slice(command.length).trim().toLowerCase()
          const rows = await connected.history(id)
          let displayed = false
          for (const row of rows) {
            const content = typeof row.content === 'string' ? row.content : typeof row.text === 'string' ? row.text : ''
            if (content && (!filter || content.toLowerCase().includes(filter))) { stdout.write(`\n${String(row.role ?? 'message')}:\n${renderMarkdown(content)}\n`); displayed = true }
          }
          if (displayed) stdout.write('\n')
          break
        }
        case '.status': {
          if (args.length) throw new Error('Usage: .status')
          await showStatus()
          break
        }
        case '.version':
          showHeader()
          break
        case '.attach': {
          activeGateway()
          const path = input.slice(command.length).trim()
          if (!path) throw new Error('Usage: .attach <local path>')
          const item = await attachFile(localAttachmentPath(path))
          queueAttachment(item)
          stdout.write(`Queued attachment: ${item.name}\n`)
          break
        }
        case '.paste': {
          if (args.length) throw new Error('Usage: .paste')
          activeGateway()
          const item = await clipboardImage()
          queueAttachment(item)
          stdout.write(`Queued attachment: ${item.name}\n`)
          break
        }
        case '.attachments': {
          if (args.length) throw new Error('Usage: .attachments')
          activeGateway()
          const queued = attachmentQueues.get(queueKey()) ?? []
          if (!queued.length) stdout.write('No queued attachments.\n')
          else queued.forEach((item, index) => stdout.write(`${index + 1}. ${item.name} (${item.bytes.length} bytes)\n`))
          break
        }
        case '.detach': {
          if (args.length !== 1) throw new Error('Usage: .detach <number|all>')
          activeGateway()
          const key = queueKey()
          const queued = attachmentQueues.get(key) ?? []
          if (args[0] === 'all') { attachmentQueues.delete(key); stdout.write('Attachments cleared.\n'); break }
          const number = Number(args[0])
          if (!Number.isInteger(number) || number < 1 || number > queued.length) throw new Error('Unknown attachment number. Use .attachments to list them.')
          const [removed] = queued.splice(number - 1, 1)
          if (!queued.length) attachmentQueues.delete(key)
          stdout.write(`Removed attachment: ${removed.name}\n`)
          break
        }
        case '.file': {
          const path = input.slice(command.length).trim()
          if (!path) throw new Error('Usage: .file <remote path>')
          const gateway = activeGateway()
          const savedId = session.gatewaySessions?.[gatewaySessionKey(gateway)]
          const sessionId = savedId ? await remoteSession(gateway, await connection()) : undefined
          const result = await readRemoteText(gateway.url, path, await fileHeaders(gateway), gateway.profile, sessionId)
          stdout.write(`${result.text}${result.text.endsWith('\n') ? '' : '\n'}`)
          if (result.truncated) stdout.write('[Remote file preview truncated.]\n')
          break
        }
        case '.download': {
          const argument = input.slice(command.length).trim()
          const separator = /\s+--to\s+/.exec(argument)
          const unquote = (value: string): string => {
            const trimmed = value.trim()
            return trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
              (trimmed.startsWith("'") && trimmed.endsWith("'"))) ? trimmed.slice(1, -1) : trimmed
          }
          const path = unquote(separator ? argument.slice(0, separator.index) : argument)
          const local = separator ? unquote(argument.slice(separator.index + separator[0].length)) : undefined
          if (!path || (separator && !local)) throw new Error('Usage: .download <remote path> [--to <local file>]')
          const gateway = activeGateway()
          const savedId = session.gatewaySessions?.[gatewaySessionKey(gateway)]
          const sessionId = savedId ? await remoteSession(gateway, await connection()) : undefined
          const destination = local?.startsWith('~/') ? `${homedir()}/${local.slice(2)}` : local
          const saved = await downloadRemoteFile(gateway.url, path, destination, await fileHeaders(gateway), gateway.profile, sessionId)
          stdout.write(`Downloaded to ${saved}\n`)
          break
        }
        case '.activity': {
          if (args.length > 1 || (args.length === 1 && !['on', 'off'].includes(args[0]))) throw new Error('Usage: .activity [on|off]')
          showActivity = args.length ? args[0] === 'on' : !showActivity
          stdout.write(`Activity ${showActivity ? 'on' : 'off'}.\n`)
          break
        }
        // Authentication is stored per gateway, and a successful login also selects that gateway.
        case '.login': {
          if (args.length === 0) {
            if (!gateways.length) stdout.write('No saved gateways.\n')
            else {
              stdout.write('Gateways:\n')
              for (const gateway of gateways) stdout.write(`${gateway.url === activeUrl ? '* ' : '  '}${gateway.name}: ${gateway.url} (${gateway.provider})\n`)
            }
            break
          }
          const target = loginTarget(args, gateways)
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(target.name)) {
            throw new Error('Gateway name must be 1–64 letters, digits, dots, underscores, or hyphens.')
          }
          const existingName = gateways.find(gateway => gateway.name.toLowerCase() === target.name.toLowerCase())
          const existingUrl = gateways.find(gateway => gateway.url === target.url)
          if (existingName && existingName.url !== target.url) throw new Error(`Name ${target.name} is already used for another URL.`)
          if (existingUrl && existingUrl.name.toLowerCase() !== target.name.toLowerCase()) {
            throw new Error(`That URL is already saved as ${existingUrl.name}.`)
          }

          const token = tokenFor(target.name)
          const mode = await detectSignIn(target.url, Boolean(token))
          let provider: string
          if (mode === 'token') {
            if (!token) throw new Error('Set HERMES_SESSION_TOKEN before using session-token login.')
            provider = await verifyToken(target.url, token)
            delete auths[target.url]
            await storage.saveAuths(auths)
          } else {
            let auth: NativeAuth | undefined = auths[target.url]
            if (auth) {
              try {
                auth = auth.expiresAt <= Date.now() / 1000 + 60 ? await refreshNativeAuth(auth) : auth
                await verifyNativeAuth(auth)
              } catch {
                auth = undefined
              }
            }
            if (!auth) {
              statusReporter.report('blocked', promptName)
              try { auth = await browserLogin(target.url) } finally { statusReporter.report('idle', promptName) }
            }
            await verifyNativeAuth(auth)
            auths[target.url] = auth
            await storage.saveAuths(auths)
            provider = auth.provider
          }
          const gateway: SavedGateway = { name: existingName?.name ?? target.name, url: target.url, provider, mode,
            ...(existingName?.profile ? { profile: existingName.profile } : {}) }
          gateways = [...gateways.filter(item => item.name.toLowerCase() !== gateway.name.toLowerCase()), gateway]
          await storage.saveGateways(gateways)
          const gatewayChanged = activeUrl !== gateway.url
          activeUrl = gateway.url
          if (gatewayChanged) await selectDefaultSession()
          else {
            session.activeGateway = gateway.url
            await storage.saveSession(session)
            refreshPrompt()
          }
          if (clientUrl === gatewaySessionKey(gateway)) closeConnection()
          stdout.write(`Authenticated ${gateway.name}: ${gateway.url} (${provider}).\n`)
          await showSelection()
          break
        }
        case '.use': {
          if (args.length !== 1) throw new Error('Usage: .use <gateway-name>')
          const gateway = gateways.find(item => item.name.toLowerCase() === args[0].toLowerCase())
          if (!gateway) throw new Error(`Unknown gateway: ${args[0]}`)
          const gatewayChanged = activeUrl !== gateway.url
          activeUrl = gateway.url
          if (gatewayChanged) await selectDefaultSession()
          stdout.write(`Using ${gateway.name}.\n`)
          await showSelection()
          break
        }
        // A session switch changes the local record, then resumes only its matching remote conversation.
        case '.session': {
          const gateway = activeGateway()
          const key = gatewaySessionKey(gateway)
          const name = input.slice(command.length).trim()
          await titleUpdate.catch(() => undefined)
          if (!name) {
            const saved = await storage.listSessions(key)
            const names = new Set(saved.map(record => record.name))
            names.add(session.name)
            stdout.write(`Sessions on ${gateway.name}:\n`)
            for (const candidate of [...names].sort((left, right) => left.localeCompare(right))) {
              stdout.write(`${candidate === session.name ? '* ' : '  '}${candidate}${saved.some(record => record.name === candidate) ? '' : ' (new)'}\n`)
            }
            break
          }
          if (name === session.name) {
            stdout.write(`Already using session ${session.name}.\n`)
            break
          }
          const selected = await storage.openSession(name)
          selected.activeGateway = gateway.url
          await storage.saveSession(selected)
          closeConnection()
          session = selected
          refreshPrompt()
          if (selected.gatewaySessions?.[key]) {
            try {
              await remoteSession(gateway, await connection())
              stdout.write(`Using session ${session.name}.\n`)
            } catch (error) {
              stdout.write(`Using session ${session.name}, but could not resume it: ${error instanceof Error ? error.message : String(error)}\n`)
            }
          } else {
            stdout.write(`Using new session ${session.name}. Send a message to create its conversation.\n`)
          }
          await showStatus()
          break
        }
        case '.logout': {
          const name = args[0] ?? (gateways.length === 1 ? gateways[0].name : undefined)
          if (!name || args.length > 1) throw new Error('Usage: .logout <gateway-name>')
          const gateway = gateways.find(item => item.name.toLowerCase() === name.toLowerCase())
          if (!gateway) throw new Error(`Unknown gateway: ${name}`)
          gateways = gateways.filter(item => item !== gateway)
          delete auths[gateway.url]
          await storage.saveAuths(auths)
          await storage.saveGateways(gateways)
          if (clientUrl === gatewaySessionKey(gateway)) closeConnection()
          if (activeUrl === gateway.url) {
            activeUrl = gateways.length === 1 ? gateways[0].url : undefined
            await selectDefaultSession()
          }
          stdout.write(`Forgot ${gateway.name}.\n`)
          await showSelection()
          break
        }
        // Projects and their folders belong to the selected remote gateway profile.
        case '.project': {
          const values = projectArguments(input.slice(command.length).trim())
          const action = values.shift() ?? 'list'
          const gateway = activeGateway()
          const connected = await connection()
          if (action === 'list' && values.length === 0) {
            const projects = await connected.projects()
            if (!projects.length) stdout.write('No projects on this gateway and profile.\n')
            else for (const project of projects) {
              stdout.write(`${project.name} (${project.slug})${project.archived ? ' [archived]' : ''}\n`)
              for (const folder of project.folders) stdout.write(`  ${folder.primary ? '* ' : '  '}${folder.path}\n`)
            }
            break
          }
          if (action === 'create' && values.length === 1 && values[0].trim()) {
            const project = await connected.createProject(values[0])
            stdout.write(`Created project ${project.name} (${project.slug}).\n`)
            break
          }
          if ((action === 'add-folder' && values.length === 2) || (action === 'use' && values.length === 1)) {
            const matches = (await connected.projects()).filter(project => [project.id, project.slug, project.name].some(value => value.toLowerCase() === values[0].toLowerCase()))
            if (matches.length !== 1) throw new Error(matches.length ? 'Project name is ambiguous; use its slug or ID.' : `Unknown project: ${values[0]}`)
            const project = matches[0]
            if (project.archived) throw new Error('That project is archived.')
            if (action === 'add-folder') {
              if (!/^(?:\/|~(?:\/|$)|[A-Za-z]:[\\/]|\\\\)/.test(values[1])) throw new Error('Use an absolute remote folder path or a path beginning with ~/.')
              const updated = await connected.addProjectFolder(project.id, values[1])
              stdout.write(`Added remote folder to ${updated.name}.\n`)
              break
            }
            if (!project.primaryPath) throw new Error('This project has no folder. Add one with .project add-folder first.')
            const key = gatewaySessionKey(gateway)
            const saved = session.gatewaySessions?.[key]
            if (saved) {
              const id = await remoteSession(gateway, connected)
              const moved = await connected.moveProjectSession(id, saved, project.primaryPath)
              attachedSessionId = moved.sessionId
              attachedRevision = moved.revision
            } else {
              // The first session is created in the project directly, without creating and replacing another conversation.
              const remote = await connected.session(undefined, session.name, false, project.primaryPath)
              attachedSessionId = remote.sessionId; attachedStoredId = remote.storedId; attachedRevision = remote.revision
              session.gatewaySessions = { ...session.gatewaySessions, [key]: remote.storedId }
            }
            // Remember the project folder if Hermes has not yet persisted a newly created conversation.
            session.gatewayProjectCwds = { ...session.gatewayProjectCwds, [key]: project.primaryPath }
            await storage.saveSession(session)
            promptProject = project.name.replace(/\p{Cc}/gu, ' ').trim() || undefined
            refreshPrompt()
            stdout.write(`Session ${session.name} is using project ${project.name}: ${project.primaryPath}\n`)
            break
          }
          throw new Error('Usage: .project [list] | .project create <name> | .project add-folder <project> <remote-path> | .project use <project>')
        }
        // The primary profile uses the legacy unqualified key; other profiles use distinct keys.
        case '.profile': {
          const gateway = activeGateway()
          const connected = await connection()
          const profiles = await connected.profiles()
          if (!profiles.length) throw new Error('Gateway has no available profiles.')
          const primary = profiles.find(profile => profile.isDefault) ?? profiles[0]!
          const name = input.slice(command.length).trim()
          if (!name) {
            stdout.write(`Profiles on ${gateway.name}:\n`)
            for (const profile of profiles) {
              const selected = gateway.profile ? profile.name === gateway.profile : profile.name === primary.name
              stdout.write(`${selected ? '* ' : '  '}${profile.name}${profile.displayName && profile.displayName !== profile.name ? ` (${profile.displayName})` : ''}\n`)
            }
            break
          }
          const chosen = profiles.find(profile => profile.name.toLowerCase() === name.toLowerCase())
          if (!chosen) throw new Error(`Unknown profile: ${name}`)
          const selectedProfile = chosen.name === primary.name ? undefined : chosen.name
          if (gateway.profile === selectedProfile) {
            stdout.write(`Already using profile ${chosen.name}.\n`)
            await showStatus()
            break
          }
          gateway.profile = selectedProfile
          await storage.saveGateways(gateways)
          await selectDefaultSession()
          stdout.write(`Using profile ${chosen.name}.\n`)
          await showStatus()
          break
        }
        // Model lookup and changes are scoped to the current gateway/profile and, when present, session.
        case '.model':
        case '/model': {
          const gateway = activeGateway()
          const connected = await connection()
          const savedId = session.gatewaySessions?.[gatewaySessionKey(gateway)]
          const modelSessionId = savedId ? await remoteSession(gateway, connected) : undefined
          if (args.length === 0) {
            const current = await connected.currentSelection(modelSessionId)
            const options = await connected.modelOptions(modelSessionId)
            const choices = options.providers.flatMap(provider => (provider.models ?? []).map(model => ({ provider: provider.slug, model })))
            const matches = choices.filter(choice => choice.model === current.model && (!current.provider || choice.provider === current.provider))
            stdout.write(`Gateway: ${colors.gatewayStatus(gateway.name)}\n`)
            stdout.write(`Profile: ${colors.profileStatus(current.profile ?? gateway.profile ?? 'unknown')}\n`)
            stdout.write(`Model: ${colors.modelStatus(current.model ? `${current.provider ? `${current.provider}:` : ''}${current.model}` : 'unknown')}\n`)
            stdout.write('Models:\n')
            for (const choice of choices) {
              const active = matches.length === 1 && choice === matches[0]
              stdout.write(`${active ? '* ' : '  '}${choice.provider}:${choice.model}\n`)
            }
            if (!choices.length) stdout.write('  No models listed by the gateway.\n')
            if (matches.length !== 1) stdout.write(`Current: ${current.model ? `* ${current.provider ? `${current.provider}:` : ''}${current.model}` : 'unknown'}\n`)
            break
          }
          const options = await connected.modelOptions(modelSessionId)
          const confirm = args.at(-1) === '--confirm'
          const modelArgs = confirm ? args.slice(0, -1) : args
          if (modelArgs.length === 0) throw new Error('Usage: .model <name> [--confirm]')
          const selected = chooseModel(options, modelArgs)
          const id = await remoteSession(gateway, connected)
          const result = await connected.setModel(id, selected.provider, selected.model, confirm)
          if (result.confirm_required) throw new Error(`${result.confirm_message ?? 'Gateway requires confirmation for this model.'}\nRun .model ${selected.provider}:${selected.model} --confirm to accept.`)
          stdout.write(`Model ${result.deferred ? 'queued' : 'set'}: ${selected.provider}:${selected.model}\n`)
          await showStatus()
          break
        }
        case '.exit':
        case '.bye':
        case '.quit':
        case '/exit':
        case '/quit':
          closeConnection()
          terminal.close()
          await statusReporter.close()
          return
        default:
          if (command.startsWith('.')) {
            stdout.write(`Unknown command: ${command}. Type .help.\n`)
            break
          }
          {
            statusReporter.report('working', promptName)
            try {
              const pendingKey = queueKey()
              const gateway = activeGateway()
              const connected = await connection()
              const id = await remoteSession(gateway, connected)
              // /title changes the existing conversation and moves its local lookup rather than starting over.
              if (/^\/[^\s/]+(?:\s|$)/.test(input)) {
              if (command.toLowerCase() === '/title') {
                const requestedTitle = input.slice(command.length).trim()
                if (requestedTitle) {
                  await storage.assertSessionNameAvailable(requestedTitle, session.name, gatewaySessionKey(gateway))
                  const renamed = await connected.renameSession(id, attachedStoredId!, requestedTitle, attachedRevision)
                  attachedSessionId = renamed.sessionId
                  attachedRevision = renamed.revision
                  await rememberTitle(gatewaySessionKey(gateway), renamed.title)
                  stdout.write(`Title: ${renamed.title}\n`)
                } else {
                  stdout.write(`Title: ${await connected.sessionTitle(id) ?? promptName}\n`)
                }
                } else await runSlash(connected, id, input)
              } else await sendChat(connected, id, input, pendingKey)
              statusReporter.report('done', promptName)
            } catch (error) {
              statusReporter.report('error', promptName)
              throw error
            }
          }
      }
    } catch (error) {
      stdout.write(`${error instanceof Error ? error.message : String(error)}\n`)
    }

    if (stdin.isTTY) terminal.prompt()
  }
  closeConnection()
  await statusReporter.close()
}

void main().catch((error: unknown) => {
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
