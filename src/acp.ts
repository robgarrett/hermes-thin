import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { AgentContext, NewSessionRequest } from '@agentclientprotocol/sdk' with { 'resolution-mode': 'import' }
import { basename, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { attachment, type Attachment } from './attachments.js'
import { refreshNativeAuth } from './auth.js'
import type { CliOptions } from './cli.js'
import { GatewayClient, type GatewayEvent } from './gateway.js'
import { createStorage } from './storage.js'

/** An ACP conversation owns its socket, so concurrent editor sessions cannot mix gateway events. */
type BridgeSession = { client: GatewayClient; runtimeId: string; profile?: string; turn?: { cancelled: boolean; submitted: boolean; admitted: boolean; cancelRequested: boolean; interrupt?: Promise<void> } }

/** Serve ACP over stdio while the existing authenticated gateway carries the remote conversation. */
export async function runAcp(options: CliOptions): Promise<void> {
  const acp = await import('@agentclientprotocol/sdk')
  const storage = createStorage(options.configPath)
  await storage.initialize()
  const sessions = new Map<string, BridgeSession>()
  let canReadFiles = false
  const app = acp.agent({ name: 'Hermes Thin' })
  const version = (JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }).version

  app.onRequest(acp.methods.agent.initialize, ({ params }) => {
    canReadFiles = params.clientCapabilities?.fs?.readTextFile === true
    return { protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: 'hermes-thin', version },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } }
  })

  type SavedAcp = { gatewayUrl: string; profile?: string; storedId: string; cwd: string }
  const acpDir = join(storage.dataDir, 'acp-sessions')
  /** Create or strictly resume a remote conversation in its original gateway and profile. */
  async function openSession(params: NewSessionRequest, client: AgentContext, sessionId: string = randomUUID(), saved?: SavedAcp): Promise<{ sessionId: string }> {
    // Local MCP processes and workspace paths cannot safely be assumed to exist on the remote host.
    if (params.mcpServers.length || params.additionalDirectories?.length || params.systemPrompt) {
      throw acp.RequestError.invalidParams(undefined, 'Remote ACP sessions do not support client MCP servers, additional directories, or system prompts.')
    }
    const gateways = await storage.loadGateways()
    const record = await storage.openSession(options.sessionName)
    const selected = saved ? gateways.find(item => item.url === saved.gatewayUrl) : options.gateway ? gateways.find(item => item.name.toLowerCase() === options.gateway!.toLowerCase()) :
      gateways.find(item => item.url === record.activeGateway) ?? (gateways.length === 1 ? gateways[0] : undefined)
    if (!selected) throw acp.RequestError.authRequired(undefined, 'Select a saved gateway with --gateway; sign in with .login in the terminal first.')
    const auths = await storage.loadAuths()
    let auth = auths[selected.url]
    if (selected.mode === 'browser' && auth && auth.expiresAt <= Date.now() / 1000 + 60) {
      auth = await refreshNativeAuth(auth)
      auths[selected.url] = auth
      await storage.saveAuths(auths)
    }
    const token = process.env[`HERMES_SESSION_TOKEN_${selected.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ?? process.env.HERMES_SESSION_TOKEN
    const gateway = { ...selected, profile: saved ? saved.profile : options.profile === undefined ? selected.profile : options.profile || undefined }
    const connection = await GatewayClient.connect(gateway, auth, token)
    try {
      if (!saved && options.profile) {
        const profiles = await connection.profiles()
        const profile = profiles.find(item => item.name.toLowerCase() === options.profile!.toLowerCase())
        if (!profile) throw acp.RequestError.invalidParams(undefined, `Unknown profile: ${options.profile}`)
        // Profiles are normally case-sensitive at the gateway; require its canonical spelling here.
        if (gateway.profile !== profile.name) throw acp.RequestError.invalidParams(undefined, `Use the profile name ${profile.name}.`)
      }
      // Newer Hermes gateways require an explicit opt-in before sending approval requests.
      try { await connection.request('client.capabilities', { server_requests: true }) } catch (error) {
        if (!/unknown method|method not found|not handled/i.test(error instanceof Error ? error.message : String(error))) throw error
      }
      const remote = await connection.session(saved?.storedId, 'Hermes Thin ACP', Boolean(saved))
      if (!saved) {
        await mkdir(acpDir, { recursive: true, mode: 0o700 })
        await writeFile(join(acpDir, `${sessionId}.json`), JSON.stringify({ gatewayUrl: gateway.url, profile: gateway.profile, storedId: remote.storedId, cwd: params.cwd }), { mode: 0o600, flag: 'wx' })
      }
      const session: BridgeSession = { client: connection, runtimeId: remote.sessionId, profile: gateway.profile }
      sessions.set(sessionId, session)
      connection.onServerRequest(async (method, request, signal) => {
        if (method !== 'approval') throw new Error(`Gateway request ${method} is not supported by the ACP bridge.`)
        // Always let the editor choose; closing or cancelling the permission dialog denies access.
        const title = [request.description, request.command, request.path, request.host].filter(value => typeof value === 'string' && value).join('\n') || 'Hermes requests permission'
        const allowed = Array.isArray(request.choices) && request.choices.length ? request.choices : ['once', 'deny']
        const permissionOptions = [ { optionId: 'once', name: 'Allow once', kind: 'allow_once' as const },
          { optionId: 'always', name: 'Always allow', kind: 'allow_always' as const },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const } ].filter(option => allowed.includes(option.optionId))
        if (!permissionOptions.length) return { choice: 'deny' }
        const result = await client.request(acp.methods.client.session.requestPermission, {
          sessionId, toolCall: { toolCallId: typeof request.request_id === 'string' ? request.request_id : randomUUID(), title },
          options: permissionOptions
        }, { cancellationSignal: signal, stopWaitingOnCancel: true }) as { outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } }
        const choice = result.outcome.outcome === 'selected' ? result.outcome.optionId : 'deny'
        return { choice: permissionOptions.some(option => option.optionId === choice) ? choice : 'deny' }
      })
      return { sessionId }
    } catch (error) { connection.close(); throw error }
  }
  app.onRequest(acp.methods.agent.session.new, ({ params, client }) => openSession(params, client))
  app.onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(params.sessionId)) throw acp.RequestError.sessionNotFound(params.sessionId)
    let saved: SavedAcp
    try { saved = JSON.parse(await readFile(join(acpDir, `${params.sessionId}.json`), 'utf8')) as SavedAcp }
    catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') throw acp.RequestError.sessionNotFound(params.sessionId)
      throw error
    }
    if (saved.cwd !== params.cwd) throw acp.RequestError.invalidParams(undefined, 'The workspace does not match the original ACP session.')
    if (sessions.has(params.sessionId)) throw acp.RequestError.invalidParams(undefined, 'This session is already loaded.')
    await openSession(params, client, params.sessionId, saved)
    const session = sessions.get(params.sessionId)!
    try {
      const messages = await session.client.history(session.runtimeId)
      // Replay message rows before responding so the editor reconstructs the conversation.
      for (const row of messages) {
        const role = row.role
        const raw = row.content ?? row.text
        const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.map(part => typeof part === 'object' && part !== null && typeof part.text === 'string' ? part.text : '').join('') : ''
        const thought = typeof row.reasoning_content === 'string' ? row.reasoning_content : typeof row.reasoning === 'string' ? row.reasoning : ''
        if (role === 'assistant' && thought) await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thought } }
        })
        if (text && (role === 'user' || role === 'assistant')) await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId, update: { sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text } }
        })
        if (role === 'assistant' && Array.isArray(row.tool_calls)) for (const call of row.tool_calls) {
          if (typeof call !== 'object' || call === null || typeof call.id !== 'string') continue
          const fn = typeof call.function === 'object' && call.function !== null ? call.function as Record<string, unknown> : {}
          await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: {
            sessionUpdate: 'tool_call', toolCallId: call.id, title: typeof fn.name === 'string' ? fn.name : 'Tool', status: 'in_progress', rawInput: fn.arguments
          } })
        }
        if (role === 'tool' && typeof row.tool_call_id === 'string') await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: row.tool_call_id, status: 'completed', rawOutput: raw }
        })
      }
      return {}
    } catch (error) { session.client.close(); sessions.delete(params.sessionId); throw error }
  })

  // Delay an interrupt until admission; otherwise a fast cancellation can arrive before the turn exists.
  function interrupt(session: BridgeSession, turn: NonNullable<BridgeSession['turn']>): void {
    if (turn.interrupt || !turn.admitted) return
    turn.interrupt = session.client.request('session.interrupt', { session_id: session.runtimeId, ...(session.profile ? { profile: session.profile } : {}) })
      .then(() => { turn.cancelled = true }, () => { /* A completed turn may no longer be interruptible. */ })
  }

  app.onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const session = sessions.get(params.sessionId)
    if (!session) throw acp.RequestError.sessionNotFound(params.sessionId)
    if (session.turn) throw acp.RequestError.invalidParams(undefined, 'A prompt is already running in this session.')
    const turn: NonNullable<BridgeSession['turn']> = { cancelled: false, submitted: false, admitted: false, cancelRequested: false }
    session.turn = turn
    let output = Promise.resolve()
    let reasoning = ''
    // Queue notifications to preserve the order of interleaved reasoning, tool calls and answer text.
    const update = (value: unknown): void => { output = output.then(() => client.notify('session/update', { sessionId: params.sessionId, update: value })) }
    const tools = new Map<string, string>()
    const activity = (event: GatewayEvent): void => {
      const p = event.payload ?? {}
      const text = typeof p.text === 'string' ? p.text : ''
      if (event.type === 'reasoning.delta' || event.type === 'thinking.delta' || event.type === 'subagent.thinking') {
        if (event.type === 'reasoning.delta') reasoning += text
        if (text) update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
      } else if (event.type === 'reasoning.available' && text && text !== reasoning) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })
      } else if (event.type.startsWith('tool.')) {
        const key = String(p.tool_call_id ?? p.id ?? p.name ?? 'tool')
        if (!tools.has(key)) {
          const id = randomUUID(); tools.set(key, id)
          update({ sessionUpdate: 'tool_call', toolCallId: id, title: String(p.name ?? p.tool ?? key), status: 'in_progress', rawInput: p })
        }
        if (/complete|result|end|error|fail/.test(event.type)) update({ sessionUpdate: 'tool_call_update', toolCallId: tools.get(key), status: /error|fail/.test(event.type) ? 'failed' : 'completed', rawOutput: p })
      } else if (/^(skill\.|subagent\.|status\.)/.test(event.type)) {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `[${event.type}] ${JSON.stringify(p)}\n` } })
      }
    }
    try {
      const text: string[] = []
      const attachments: Attachment[] = []
      for (const block of params.prompt) {
        if (block.type === 'text') text.push(block.text)
        else if (block.type === 'image') {
          const item = attachment('image', Buffer.from(block.data, 'base64'))
          if (!item.image || item.mime !== block.mimeType) throw acp.RequestError.invalidParams(undefined, 'Unsupported or invalid image data.')
          attachments.push(item)
        } else if (block.type === 'resource_link') {
          if (block.uri.startsWith('file:')) {
            if (!canReadFiles) throw acp.RequestError.invalidParams(undefined, 'The ACP client must support fs/read_text_file to attach local files.')
            const path = fileURLToPath(block.uri)
            const result = await client.request(acp.methods.client.fs.readTextFile, { sessionId: params.sessionId, path })
            attachments.push(attachment(block.name || basename(path), Buffer.from(result.content)))
          } else text.push(`${block.name}: ${block.uri}`)
        } else throw acp.RequestError.invalidParams(undefined, `Unsupported prompt content: ${block.type}`)
      }
      if (turn.cancelled) return { stopReason: 'cancelled' as const }
      const staged = await session.client.stageAttachments(session.runtimeId, attachments)
      if (turn.cancelled) return { stopReason: 'cancelled' as const }
      turn.submitted = true
      const result = await session.client.submit(session.runtimeId, [...text, ...staged.refs].join('\n'), delta => {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } })
      }, activity, staged.images, () => {
        turn.admitted = true
        if (turn.cancelRequested) interrupt(session, turn)
      })
      if (turn.interrupt) await turn.interrupt
      if (result.text) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result.text } })
      await output
      if (turn.cancelled || result.status === 'interrupted' || result.status === 'cancelled') return { stopReason: 'cancelled' as const }
      if (result.error) throw new Error(`Gateway error: ${result.error}`)
      if (result.status && result.status !== 'complete') throw new Error(`Gateway stopped with status: ${result.status}`)
      return { stopReason: 'end_turn' as const }
    } finally { session.turn = undefined }
  })

  app.onNotification(acp.methods.agent.session.cancel, async ({ params }) => {
    const session = sessions.get(params.sessionId)
    const turn = session?.turn
    if (!session || !turn) return
    if (!turn.submitted) { turn.cancelled = true; return }
    turn.cancelRequested = true
    interrupt(session, turn)
    if (turn.interrupt) await turn.interrupt
  })

  // stdout must contain ACP JSON only; the normal TUI header and messages never run in this mode.
  const transport = acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>)
  const connection = app.connect(transport)
  try { await connection.closed } finally { for (const session of sessions.values()) session.client.close() }
}
