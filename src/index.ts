#!/usr/bin/env node
import { clearScreenDown, createInterface, cursorTo, moveCursor } from 'node:readline'
import { stdin, stdout, stderr } from 'node:process'
import { parseArgs } from './cli.js'
import { createStorage, gatewaySessionKey, type SavedGateway } from './storage.js'
import { browserLogin, detectSignIn, refreshNativeAuth, verifyNativeAuth, type NativeAuth } from './auth.js'
import { GatewayClient, type GatewayEvent, type ModelOptions } from './gateway.js'
import { loadColors } from './colors.js'
import { createMarkdownRenderer } from './markdown.js'

const dotCommands = new Set(['.help', '.login', '.logout', '.use', '.profile', '.session', '.model', '.activity', '.exit'])
const colorEnabled = Boolean(stdout.isTTY && process.env.TERM !== 'dumb' && !('NO_COLOR' in process.env))

function gatewayUrl(raw: string): string {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an http(s) gateway URL without credentials, query, or fragment.')
  }
  return url.href.replace(/\/+$/, '')
}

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

function tokenFor(name: string): string | undefined {
  const key = `HERMES_SESSION_TOKEN_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
  return process.env[key] ?? process.env.HERMES_SESSION_TOKEN
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    stdout.write('Usage: hermes-thin [--session "name"] [--configPath path]\n')
    return
  }
  const storage = createStorage(options.configPath)
  await storage.initialize()
  const colors = await loadColors(storage.dataDir, colorEnabled)
  const renderMarkdown = createMarkdownRenderer(colors, colorEnabled)
  function colorCommand(line: string): string {
    return line.replace(/^(\s*)(\.\S+)/, (match, leading: string, command: string) =>
      dotCommands.has(command) ? `${leading}${colors.command(command)}` : match)
  }
  let session = await storage.openSession(options.sessionName)
  let gateways = await storage.loadGateways()
  const auths = await storage.loadAuths()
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
  let client: GatewayClient | undefined
  let clientUrl: string | undefined
  let attachedSessionId: string | undefined
  let attachedStoredId: string | undefined
  let attachedRevision: number | undefined
  function activeSessionKey(): string | undefined {
    const gateway = gateways.find(item => item.url === activeUrl)
    return gateway ? gatewaySessionKey(gateway) : undefined
  }
  let promptName = session.gatewayTitles?.[activeSessionKey() ?? ''] ?? session.name
  const terminalState: { current?: ReturnType<typeof createInterface> } = {}
  let titleUpdate = Promise.resolve()
  let showActivity = true

  function refreshPrompt(): void {
    promptName = session.gatewayTitles?.[activeSessionKey() ?? ''] ?? session.name
    terminalState.current?.setPrompt(`${colors.sessionTitle(promptName)}>`)
  }

  function rememberTitle(sessionKey: string, rawTitle: string): Promise<void> {
    const title = rawTitle.replace(/\p{Cc}/gu, ' ').trim()
    if (!title) return Promise.resolve()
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

  function activeGateway(): SavedGateway {
    const gateway = gateways.find(item => item.url === activeUrl)
    if (!gateway) throw new Error(gateways.length ? 'Choose a gateway with .use <name>.' : 'Sign in with .login <url> first.')
    return gateway
  }

  function closeConnection(): void {
    client?.close()
    client = undefined
    clientUrl = undefined
    attachedSessionId = undefined
    attachedStoredId = undefined
    attachedRevision = undefined
  }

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

  async function remoteSession(gateway: SavedGateway, connected: GatewayClient): Promise<string> {
    const key = gatewaySessionKey(gateway)
    const saved = session.gatewaySessions?.[key]
    if (saved && attachedStoredId === saved && attachedSessionId) return attachedSessionId
    const remote = await connected.session(saved, session.name)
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
    }
    return remote.sessionId
  }

  async function selectDefaultSession(): Promise<void> {
    await titleUpdate.catch(() => undefined)
    closeConnection()
    session = await storage.openSession('Hermes Thin')
    session.activeGateway = activeUrl
    await storage.saveSession(session)
    refreshPrompt()
  }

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

  async function sendChat(connected: GatewayClient, id: string, text: string): Promise<void> {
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
          stdout.write(`[${event.type === 'reasoning.delta' ? 'Reasoning' : event.type === 'thinking.delta' ? 'Thinking' : 'Subagent thinking'}] `)
          streamKind = event.type
        }
        stdout.write(content)
        openLine = !content.endsWith('\n')
        return
      }
      if (event.type === 'reasoning.available') {
        const content = value('text')
        if (!content || content === reasoning) return
        lineBreak()
        stdout.write(`[Reasoning] ${content}\n`)
        return
      }
      lineBreak()
      const details = Object.entries(payload).filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join(' | ')
      stdout.write(`[${event.type}]${details ? ` ${details}` : ''}\n`)
    }
    try {
      const response = await connected.submit(id, text, delta => {
        answer += delta
        streamed = true
      }, activity)
      if (!streamed && response.text) answer = response.text
      lineBreak()
      if (answer) stdout.write(`${renderMarkdown(answer)}\n`)
      if (response.error) stdout.write(`Gateway error: ${response.error}\n`)
      else if (response.status && response.status !== 'complete') stdout.write(`Gateway status: ${response.status}\n`)
    } catch (error) {
      lineBreak()
      if (answer) stdout.write(`${renderMarkdown(answer)}\n`)
      throw error
    }
  }

  async function runSlash(connected: GatewayClient, id: string, input: string): Promise<void> {
    let command = input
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

  stdout.write(`Hermes Thin — ${session.name}\nType .help for commands.\n\n`)
  if (activeSessionKey() && session.gatewaySessions?.[activeSessionKey()!]) {
    try { await remoteSession(activeGateway(), await connection()) } catch (error) {
      stdout.write(`Could not resume Hermes session: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
  const terminal = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY })
  terminalState.current = terminal
  refreshPrompt()
  if (stdin.isTTY && colorEnabled) {
    let closed = false
    terminal.once('close', () => { closed = true })
    stdin.on('keypress', (_character, key: { name?: string }) => {
      if (key?.name === 'return' || key?.name === 'enter' || key?.name === 'escape') return
      queueMicrotask(() => {
        if (closed) return
        const position = terminal.getCursorPos()
        const mutableTerminal = terminal as unknown as { cursor: number }
        const cursor = mutableTerminal.cursor
        mutableTerminal.cursor = terminal.line.length
        const end = terminal.getCursorPos()
        mutableTerminal.cursor = cursor
        if (position.rows) moveCursor(stdout, 0, -position.rows)
        cursorTo(stdout, 0)
        clearScreenDown(stdout)
        stdout.write(`${colors.sessionTitle(promptName)}>${colorCommand(terminal.line)}`)
        if (end.rows !== position.rows) moveCursor(stdout, 0, position.rows - end.rows)
        cursorTo(stdout, position.cols)
      })
    })
  }
  if (stdin.isTTY) terminal.prompt()

  for await (const line of terminal) {
    const input = line.trim()
    const [command, ...args] = input.split(/\s+/)

    try {
      switch (command) {
        case '':
          break
        case '.help':
          stdout.write('.help                   Show commands\n.login                  List saved gateways (* marks active)\n.login <url>            Add gateway using its host as the name\n.login <name> <url>     Add a named gateway\n.login <saved-name>     Reauthenticate a saved gateway\n.logout <name>          Forget one gateway\n.use <name>             Select gateway for chat\n.profile                List profiles on the active gateway\n.profile <name>         Select a profile\n.session                List saved sessions on this gateway and profile\n.session <name>         Switch to or create a session\n.model                  Show the current model\n.model <name>           Switch this session to a model\n.activity [on|off]      Toggle reasoning and tool activity\n.exit                   Exit\n/name [args]            Run a Hermes slash command\n'.split('\n').map(colorCommand).join('\n'))
          break
        case '.activity': {
          if (args.length > 1 || (args.length === 1 && !['on', 'off'].includes(args[0]))) throw new Error('Usage: .activity [on|off]')
          showActivity = args.length ? args[0] === 'on' : !showActivity
          stdout.write(`Activity ${showActivity ? 'on' : 'off'}.\n`)
          break
        }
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
            auth ??= await browserLogin(target.url)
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
          break
        }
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
          break
        }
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
            break
          }
          gateway.profile = selectedProfile
          await storage.saveGateways(gateways)
          await selectDefaultSession()
          stdout.write(`Using profile ${chosen.name}.\n`)
          break
        }
        case '.model':
        case '/model': {
          const gateway = activeGateway()
          const connected = await connection()
          const savedId = session.gatewaySessions?.[gatewaySessionKey(gateway)]
          const modelSessionId = savedId ? await remoteSession(gateway, connected) : undefined
          if (args.length === 0) {
            const current = await connected.currentSelection(modelSessionId)
            stdout.write(`Profile: ${current.profile ?? gateway.profile ?? 'unknown'}\n`)
            stdout.write(`Model: ${current.model ? `${current.provider ? `${current.provider}:` : ''}${current.model}` : 'unknown'}\n`)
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
          break
        }
        case '.exit':
        case '/exit':
        case '/quit':
          closeConnection()
          terminal.close()
          return
        default:
          if (command.startsWith('.')) {
            stdout.write(`Unknown command: ${command}. Type .help.\n`)
            break
          }
          {
            const gateway = activeGateway()
            const connected = await connection()
            const id = await remoteSession(gateway, connected)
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
            } else await sendChat(connected, id, input)
          }
      }
    } catch (error) {
      stdout.write(`${error instanceof Error ? error.message : String(error)}\n`)
    }

    if (stdin.isTTY) terminal.prompt()
  }
  closeConnection()
}

void main().catch((error: unknown) => {
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
