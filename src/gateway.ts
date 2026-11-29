import type { NativeAuth } from './auth.js'
import type { SavedGateway } from './storage.js'
import { randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import type { Attachment } from './attachments.js'

type RpcError = { code: number; message: string; data?: unknown }
type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout> }
export type GatewayEvent = { type: string; session_id?: string; payload?: Record<string, unknown> }
export type ModelOptions = {
  model?: string
  provider?: string
  providers: Array<{ slug: string; name: string; models?: string[] }>
}
export type CurrentSelection = { profile?: string; provider?: string; model?: string }
export type GatewayProfile = { name: string; displayName?: string; isDefault?: boolean }
export type SlashResult = {
  type?: 'exec' | 'plugin' | 'alias' | 'send' | 'skill' | 'prefill'
  output?: string
  warning?: string
  target?: string
  message?: string
  notice?: string
}
export type GatewayProject = { id: string; name: string; slug: string; primaryPath?: string; archived: boolean; folders: Array<{ path: string; primary: boolean }> }
export type GatewaySession = { sessionId: string; storedId: string; messageCount: number; resumed: boolean; replacedMissing: boolean; title?: string; revision?: number; inflight?: Record<string, unknown> }

/** Narrow untrusted JSON values to plain object-like records before inspecting fields. */
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Read titles from both nested and older flat gateway session snapshots. */
function snapshotTitle(snapshot: Record<string, unknown>): string | undefined {
  const info = object(snapshot.info)
  const title = typeof info?.title === 'string' ? info.title : snapshot.title
  return typeof title === 'string' && title.trim() ? title : undefined
}

/** Preserve the gateway error code in the error name while exposing its message. */
function rpcError(value: RpcError): Error {
  const error = new Error(value.message)
  error.name = `Gateway RPC ${value.code}`
  return error
}

/** Build the authenticated WebSocket URL using either a session token or a one-use ticket. */
async function connectionUrl(gateway: SavedGateway, auth?: NativeAuth, token?: string): Promise<string> {
  const url = new URL(`${gateway.url}/api/ws`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  if (gateway.mode === 'token') {
    if (!token) throw new Error(`Session token missing for ${gateway.name}.`)
    url.searchParams.set('token', token)
  } else {
    if (!auth) throw new Error(`Sign in to ${gateway.name} with .login ${gateway.name}.`)
    const response = await fetch(`${gateway.url}/api/auth/ws-ticket`, {
      method: 'POST', headers: { Authorization: `Bearer ${auth.accessToken}` }, signal: AbortSignal.timeout(15_000)
    })
    if (!response.ok) throw new Error(`Could not get a WebSocket ticket (HTTP ${response.status}). Try .login ${gateway.name}.`)
    const body: unknown = await response.json()
    const ticket = object(body)?.ticket
    if (typeof ticket !== 'string' || !ticket) throw new Error('Gateway returned an invalid WebSocket ticket.')
    url.searchParams.set('ticket', ticket)
  }
  return url.href
}

/** Multiplex JSON-RPC requests, gateway events, and session operations over one WebSocket. */
export class GatewayClient {
  private socket: WebSocket
  private nextId = 1
  private pending = new Map<number, Pending>()
  private listeners = new Set<(event: GatewayEvent) => void>()
  private profile?: string
  private serverRequestHandler?: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  private serverRequests = new Map<string, AbortController>()

  private constructor(socket: WebSocket, profile?: string) {
    this.socket = socket
    this.profile = profile
    socket.on('message', data => this.receive(data.toString()))
    socket.on('close', () => this.failPending(new Error('Gateway connection closed.')))
    socket.on('error', error => this.failPending(new Error(`Gateway connection failed: ${error.message}`)))
  }

  /** Open an authenticated socket and check whether the gateway accepts TUI sessions. */
  static async connect(gateway: SavedGateway, auth?: NativeAuth, token?: string): Promise<GatewayClient> {
    const url = await connectionUrl(gateway, auth, token)
    const socket = new WebSocket(url)
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { socket.terminate(); reject(new Error('Gateway connection timed out.')) }, 15_000)
        socket.once('open', () => { clearTimeout(timer); resolve() })
        socket.once('unexpected-response', (_request, response) => {
          clearTimeout(timer)
          response.resume()
          const status = response.statusCode ?? 0
          const detail = status === 401 || status === 403 ? ` Sign in again with .login ${gateway.name}.` :
            status === 404 ? ' This endpoint may not expose the Hermes TUI gateway.' : ''
          reject(new Error(`Gateway WebSocket rejected the connection (HTTP ${status}).${detail}`))
        })
        socket.once('error', error => { clearTimeout(timer); reject(new Error(`Gateway WebSocket connection failed: ${error.message}`)) })
        socket.once('close', () => { clearTimeout(timer); reject(new Error('Gateway WebSocket closed before opening.')) })
      })
    } catch (error) {
      socket.close()
      throw error
    }
    const client = new GatewayClient(socket, gateway.profile)
    try {
      // Older gateways do not implement runtime.describe, so only that missing-method error is tolerated.
      const runtime = object(await client.request('runtime.describe', {}))
      const create = object(runtime?.session_create)
      if (Array.isArray(create?.sources) && !create.sources.includes('tui')) {
        throw new Error('This gateway does not allow TUI sessions.')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/unknown method: runtime\.describe|method not found.*runtime\.describe/i.test(message)) {
        client.close()
        throw error
      }
    }
    return client
  }

  get open(): boolean { return this.socket.readyState === WebSocket.OPEN }
  private profileParams(): { profile?: string } { return this.profile ? { profile: this.profile } : {} }

  /** List profiles available to this authenticated gateway connection. */
  async profiles(): Promise<GatewayProfile[]> {
    const result = object(await this.request('profiles.list', { include_sessions: false }))
    if (!Array.isArray(result?.profiles)) throw new Error('Gateway returned an invalid profile list.')
    return result.profiles.map(object).filter((row): row is Record<string, unknown> =>
      typeof row?.name === 'string' && Boolean(row.name)).map(row => ({
      name: row.name as string,
      displayName: typeof row.display_name === 'string' ? row.display_name : undefined,
      isDefault: row.is_default === true
    }))
  }

  /** Subscribe to normalized events; the returned function removes the listener. */
  onEvent(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Handle gateway-to-client requests when a frontend can answer them. */
  onServerRequest(handler: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>): void {
    this.serverRequestHandler = handler
  }

  // Reject all outstanding RPCs and notify turn listeners when the socket becomes unusable.
  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
    for (const controller of this.serverRequests.values()) controller.abort()
    this.serverRequests.clear()
    for (const listener of this.listeners) listener({ type: 'connection.closed' })
  }

  // Distinguish unsolicited events, server requests, and replies before dispatching each frame.
  private receive(raw: string): void {
    let message: Record<string, unknown> | undefined
    try { message = object(JSON.parse(raw) as unknown) } catch { return }
    if (!message) return
    if (message.method === 'event') {
      const params = object(message.params)
      if (params?.type === 'request.cancel') {
        const id = object(params.payload)?.id
        if (typeof id === 'string') this.serverRequests.get(id)?.abort()
      }
      if (typeof params?.type === 'string') {
        const gatewayEvent: GatewayEvent = {
          type: params.type,
          session_id: typeof params.session_id === 'string' ? params.session_id : undefined,
          payload: object(params.payload)
        }
        for (const listener of this.listeners) listener(gatewayEvent)
      }
      return
    }
    // Interactive server requests are not implemented yet; answer promptly rather than hanging.
    if (typeof message.method === 'string' && 'id' in message) {
      const method = message.method
      const id = message.id
      const handler = this.serverRequestHandler
      if (!handler) {
        this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported client request' } }))
      } else {
        const controller = new AbortController()
        this.serverRequests.set(String(id), controller)
        void handler(method, object(message.params) ?? {}, controller.signal).then(result => {
          if (this.open && !controller.signal.aborted) this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
        }, error => {
          if (this.open && !controller.signal.aborted) this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }))
        }).finally(() => { this.serverRequests.delete(String(id)) })
      }
      return
    }
    if (typeof message.id !== 'number') return
    const pending = this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    const error = object(message.error)
    if (error && typeof error.code === 'number' && typeof error.message === 'string') {
      pending.reject(rpcError(error as RpcError))
    } else {
      pending.resolve(message.result)
    }
  }

  /** Send one JSON-RPC request and match its response by ID, with a per-request timeout. */
  request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    if (!this.open) return Promise.reject(new Error('Gateway connection is closed.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out.`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  /** Resume the saved durable ID when possible, otherwise recover or create a conversation. */
  async session(savedId: string | undefined, title: string, strict = false, cwd?: string): Promise<GatewaySession> {
    let missing = false
    if (savedId) {
      try {
        const resumed = object(await this.request('session.resume', { session_id: savedId, ...this.profileParams() }))
        if (typeof resumed?.session_id === 'string' && resumed.session_id) {
          return {
            sessionId: resumed.session_id,
            storedId: typeof resumed.stored_session_id === 'string' && resumed.stored_session_id ? resumed.stored_session_id : savedId,
            messageCount: typeof resumed.message_count === 'number' ? resumed.message_count : 0,
            resumed: true,
            replacedMissing: false,
            title: snapshotTitle(resumed),
            revision: typeof resumed.revision === 'number' ? resumed.revision : undefined,
            inflight: object(resumed.inflight)
          }
        }
        throw new Error('Gateway returned an invalid session.resume response.')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/not found|unknown session|no such session/i.test(message) || strict) throw error
        missing = true
      }
    }
    // Legacy records may contain a stale runtime ID. A unique matching TUI title can recover it.
    if (missing) {
      try {
        const listing = object(await this.request('session.list', { title, ...this.profileParams() }))
        const matches = Array.isArray(listing?.sessions) ? listing.sessions.map(object).filter(row =>
          row?.title === title && row.source === 'tui' && typeof row.id === 'string') : []
        if (matches.length === 1) {
          const recovered = object(await this.request('session.resume', { session_id: matches[0]!.id, ...this.profileParams() }))
          if (typeof recovered?.session_id === 'string' && recovered.session_id) {
            return {
              sessionId: recovered.session_id,
              storedId: typeof recovered.stored_session_id === 'string' && recovered.stored_session_id
                ? recovered.stored_session_id : matches[0]!.id as string,
              messageCount: typeof recovered.message_count === 'number' ? recovered.message_count : 0,
              resumed: true,
              replacedMissing: false,
              title: snapshotTitle(recovered),
              revision: typeof recovered.revision === 'number' ? recovered.revision : undefined
            }
          }
        }
      } catch { /* The old runtime ID cannot always be linked to a stored conversation. */ }
    }
    // Keep both IDs: future launches use the durable ID, while this connection uses the runtime ID.
    const created = object(await this.request('session.create', { source: 'tui', title, ...(cwd ? { cwd, cwd_explicit: true } : {}), ...this.profileParams() }))
    if (typeof created?.session_id !== 'string') throw new Error('Gateway did not return a session ID.')
    if (typeof created.stored_session_id !== 'string' || !created.stored_session_id) {
      throw new Error('Gateway did not return a durable session ID.')
    }
    return { sessionId: created.session_id, storedId: created.stored_session_id, messageCount: 0,
      resumed: false, replacedMissing: missing, title: snapshotTitle(created),
      revision: typeof created.revision === 'number' ? created.revision : undefined }
  }

  /** Parse a project returned by Hermes without treating remote paths as local paths. */
  private project(value: unknown): GatewayProject {
    const row = object(value)
    if (!row || typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.slug !== 'string' || !Array.isArray(row.folders)) {
      throw new Error('Gateway returned an invalid project.')
    }
    const folders = row.folders.map(object).filter((folder): folder is Record<string, unknown> => typeof folder?.path === 'string')
      .map(folder => ({ path: folder.path as string, primary: folder.is_primary === true }))
    return { id: row.id, name: row.name, slug: row.slug, archived: row.archived === true,
      primaryPath: typeof row.primary_path === 'string' && row.primary_path ? row.primary_path : folders.find(folder => folder.primary)?.path ?? folders[0]?.path, folders }
  }

  /** Read the project registry belonging to this gateway profile. */
  async projects(): Promise<GatewayProject[]> {
    const result = object(await this.request('projects.list', this.profileParams()))
    if (!Array.isArray(result?.projects)) throw new Error('Gateway returned an invalid project list.')
    return result.projects.map(project => this.project(project))
  }

  /** Resolve the current remote workspace to its owning project, without guessing from local state. */
  async sessionProject(sessionId: string, storedId?: string): Promise<{ name: string } | undefined> {
    let info: Record<string, unknown> | undefined
    try { info = object(await this.request('session.info', { session_id: sessionId, ...this.profileParams() })) }
    catch (error) {
      if (!storedId || !/unknown method|method not found|not available|not handled/i.test(error instanceof Error ? error.message : String(error))) throw error
      // Some Hermes backends omit session.info but provide the same metadata when resuming.
      const snapshot = object(await this.request('session.resume', { session_id: storedId, ...this.profileParams() }))
      if (typeof snapshot?.session_id !== 'string' || snapshot.session_id !== sessionId) {
        throw new Error('Gateway returned a different session while reading project status.', { cause: error })
      }
      info = snapshot
    }
    const nested = object(info?.info)
    const direct = object(info?.project) ?? object(nested?.project)
    if (typeof direct?.name === 'string' && direct.name) return { name: direct.name }
    const cwd = typeof info?.cwd === 'string' ? info.cwd : typeof nested?.cwd === 'string' ? nested.cwd : undefined
    if (!cwd) return undefined
    const result = object(await this.request('projects.for_cwd', { cwd, ...this.profileParams() }))
    if (!result) throw new Error('Gateway returned an invalid project lookup.')
    return result.project == null ? undefined : this.project(result.project)
  }

  /** Create a Hermes project; the gateway owns and persists the resulting metadata. */
  async createProject(name: string): Promise<GatewayProject> {
    const result = object(await this.request('projects.create', { name, ...this.profileParams() }))
    return this.project(result?.project)
  }

  /** Register a path on the remote machine, leaving the project's existing primary folder intact. */
  async addProjectFolder(id: string, path: string): Promise<GatewayProject> {
    const result = object(await this.request('projects.add_folder', { id, path, ...this.profileParams() }))
    return this.project(result?.project)
  }

  /** Change an existing conversation's workspace with the gateway's revision and generation fences. */
  async moveProjectSession(sessionId: string, storedId: string, cwd: string): Promise<{ sessionId: string; revision?: number }> {
    // Fetch fresh mutation identity immediately before moving; never retry an ambiguous mutation.
    const snapshot = object(await this.request('session.resume', { session_id: storedId, omit_messages: true, ...this.profileParams() }))
    if (!snapshot || typeof snapshot.session_id !== 'string') throw new Error('Gateway returned an invalid session snapshot.')
    sessionId = snapshot.session_id
    if (typeof snapshot.revision === 'number' && typeof snapshot.execution_generation === 'number') {
      const result = object(await this.request('session.mutate', { session_id: sessionId, request_id: randomUUID(),
        expected_revision: snapshot.revision, expected_generation: snapshot.execution_generation, operation: 'workspace', payload: { cwd } }))
      if (!result || result.operation !== 'workspace' || result.session_id !== sessionId || typeof result.revision !== 'number') {
        throw new Error('Gateway did not confirm the workspace change. Check the remote session before retrying.')
      }
      return { sessionId, revision: result.revision }
    }
    // Legacy gateways expose a direct workspace move. Never fall back after a failed canonical mutation.
    const moved = object(await this.request('session.workspace.move', { session_key: storedId, cwd, ...this.profileParams() }))
    if (!moved || typeof moved.cwd !== 'string' || !moved.cwd) throw new Error('Gateway did not confirm the workspace change.')
    return { sessionId }
  }

  /** Return gateway transcript rows without interpreting remote paths or tool calls as local actions. */
  async history(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const result = object(await this.request('session.history', { session_id: sessionId, ...this.profileParams() }))
    if (!Array.isArray(result?.messages)) throw new Error('Gateway returned an invalid session history.')
    return result.messages.map(object).filter((row): row is Record<string, unknown> => Boolean(row))
  }

  /** Rename a conversation with revision checking, falling back to the legacy title RPC. */
  async renameSession(sessionId: string, storedId: string, title: string, revision?: number): Promise<{ sessionId: string; revision?: number; title: string }> {
    if (revision === undefined) {
      let result: Record<string, unknown> | undefined
      try {
        result = object(await this.request('session.title', { session_id: sessionId, title, ...this.profileParams() }))
      } catch (error) {
        if (/unknown method|method not found|unsupported/i.test(error instanceof Error ? error.message : String(error))) {
          throw new Error('This gateway does not support renaming this session. Update Hermes on the gateway to use /title.', { cause: error })
        }
        throw error
      }
      if (typeof result?.title !== 'string' || !result.title.trim()) {
        throw new Error('Gateway returned an invalid session.title result.')
      }
      return { sessionId, title: result.title }
    }
    // A conflict means the session changed since our snapshot; refresh its revision and retry once.
    let requestId = randomUUID()
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = object(await this.request('session.mutate', {
          session_id: sessionId, request_id: requestId, expected_revision: revision,
          operation: 'rename', payload: { title }
        }))
        if (result?.operation !== 'rename' || result.session_id !== sessionId || typeof result.revision !== 'number') {
          throw new Error('Gateway returned an invalid rename result.')
        }
        return { sessionId, revision: result.revision, title: typeof result.title === 'string' ? result.title : title }
      } catch (error) {
        if (attempt || !/revision_conflict/i.test(error instanceof Error ? error.message : String(error))) throw error
        const snapshot = object(await this.request('session.resume', { session_id: storedId, omit_messages: true, ...this.profileParams() }))
        if (typeof snapshot?.session_id !== 'string' || typeof snapshot.revision !== 'number') {
          throw new Error('Gateway did not return a valid session revision after a conflict.', { cause: error })
        }
        sessionId = snapshot.session_id
        revision = snapshot.revision
        requestId = randomUUID()
      }
    }
    throw new Error('Could not rename the session.')
  }

  /** Fetch the title associated with a live gateway session. */
  async sessionTitle(sessionId: string): Promise<string | undefined> {
    const info = object(await this.request('session.info', { session_id: sessionId }))
    return typeof info?.title === 'string' && info.title.trim() ? info.title : undefined
  }

  /** Fetch selectable models for this profile and, when supplied, the active session. */
  async modelOptions(sessionId?: string): Promise<ModelOptions> {
    const result = object(await this.request('model.options', { ...(sessionId ? { session_id: sessionId } : {}), explicit_only: true, ...this.profileParams() }))
    if (!Array.isArray(result?.providers)) throw new Error('Gateway returned an invalid model list.')
    return result as ModelOptions
  }

  /** Combine session metadata with profile and model defaults when individual fields are missing. */
  async currentSelection(sessionId?: string): Promise<CurrentSelection> {
    let info: Record<string, unknown> | undefined
    if (sessionId) {
      try { info = object(await this.request('session.info', { session_id: sessionId })) } catch { /* Fall back to gateway defaults. */ }
    }
    const selection: CurrentSelection = {
      profile: typeof info?.profile_name === 'string' ? info.profile_name : undefined,
      provider: typeof info?.provider === 'string' ? info.provider : undefined,
      model: typeof info?.model === 'string' ? info.model : undefined
    }
    selection.profile ??= this.profile
    if (!selection.profile) {
      try {
        const roster = object(await this.request('profiles.list', { include_sessions: false }))
        const rows = Array.isArray(roster?.profiles) ? roster.profiles.map(object) : []
        const first = rows.find(row => row?.is_default === true) ?? rows[0]
        if (typeof first?.name === 'string') selection.profile = first.name
      } catch { /* Older gateways may not expose profiles.list. */ }
    }
    if (!selection.model || !selection.provider) {
      try {
        let options: ModelOptions
        try { options = await this.modelOptions(sessionId) } catch (error) {
          if (!sessionId) throw error
          options = await this.modelOptions()
        }
        selection.model ??= options.model
        selection.provider ??= options.provider
      } catch { /* Keep any session.info fields that were available. */ }
    }
    return selection
  }

  /** Ask the gateway to change this session's model, optionally confirming an expensive choice. */
  async setModel(sessionId: string, provider: string, model: string, confirm = false): Promise<{ deferred?: boolean; confirm_required?: boolean; confirm_message?: string }> {
    const result = object(await this.request('config.set', {
      session_id: sessionId, key: 'model', value: `${model} --provider ${provider} --session`,
      ...this.profileParams(),
      ...(confirm ? { confirm_expensive_model: true } : {})
    }))
    return result ?? {}
  }

  /** Upload queued bytes to the submitting session and collect the references needed by the prompt. */
  async stageAttachments(sessionId: string, attachments: Attachment[]): Promise<{ refs: string[]; images: Array<{ path: string; mime: string }> }> {
    const refs: string[] = []
    const images: Array<{ path: string; mime: string }> = []
    // Image bytes and ordinary files use different RPCs and return different submission metadata.
    for (const item of attachments) {
      const result = object(await this.request(item.image ? 'image.attach_bytes' : 'file.attach', {
        session_id: sessionId, ...this.profileParams(),
        ...(item.image ? { content_base64: item.bytes.toString('base64'), filename: item.name } :
          { data_url: `data:application/octet-stream;base64,${item.bytes.toString('base64')}`, name: item.name })
      }))
      if (result?.attached !== true) throw new Error(`Gateway could not attach ${item.name}.`)
      if (item.image) {
        const mime = typeof result.mime === 'string' ? result.mime : item.mime
        if (typeof result.path !== 'string' || !mime) throw new Error(`Gateway returned an invalid image attachment for ${item.name}.`)
        images.push({ path: result.path, mime })
      } else {
        if (typeof result.ref_text !== 'string' || !result.ref_text) throw new Error(`Gateway returned an invalid file attachment for ${item.name}.`)
        refs.push(result.ref_text)
      }
    }
    return { refs, images }
  }

  /** Execute a slash command, falling back to gateway command dispatch when necessary. */
  async slash(sessionId: string, command: string): Promise<SlashResult> {
    const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(command)
    if (!match) throw new Error('Invalid slash command.')
    let result: Record<string, unknown> | undefined
    try {
      result = object(await this.request('slash.exec', { session_id: sessionId, command: command.slice(1), ...this.profileParams() }))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/unknown method: slash\.exec|method not found|not handled|not a slash command/i.test(message)) throw error
      result = object(await this.request('command.dispatch', {
        session_id: sessionId, name: match[1].toLowerCase(), arg: match[2]?.trim() ?? '', ...this.profileParams()
      }))
    }
    if (!result) throw new Error('Gateway returned an invalid slash command response.')
    return result as SlashResult
  }

  /** Submit a turn, forward its streaming events, and resolve when the matching session completes. */
  async submit(sessionId: string, text: string, onDelta: (text: string) => void, onActivity?: (event: GatewayEvent) => void,
    images: Array<{ path: string; mime: string }> = [], onAdmitted?: () => void): Promise<{ text?: string; status?: string; error?: string }> {
    let received = false
    let resolveDone!: (value: { text?: string; status?: string; error?: string }) => void
    let rejectDone!: (error: Error) => void
    const done = new Promise<{ text?: string; status?: string; error?: string }>((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
    const timer = setTimeout(() => rejectDone(new Error('Timed out waiting for the gateway response.')), 30 * 60_000)
    // Install the listener before admission so fast responses cannot finish before we observe them.
    const off = this.onEvent(event => {
      if (event.type === 'connection.closed') { rejectDone(new Error('Gateway disconnected during the response.')); return }
      if (event.session_id !== sessionId) return
      if (/^(thinking\.|reasoning\.|tool\.|skill\.|subagent\.)/.test(event.type) || event.type === 'status.update') onActivity?.(event)
      if (event.type === 'message.delta' && typeof event.payload?.text === 'string') {
        received = true
        onDelta(event.payload.text)
      }
      if (event.type === 'message.complete') {
        const payload = event.payload ?? {}
        resolveDone({
          text: received ? undefined : typeof payload.text === 'string' ? payload.text : undefined,
          status: typeof payload.status === 'string' ? payload.status : undefined,
          error: typeof payload.error === 'string' ? payload.error : undefined
        })
      }
    })
    try {
      const params = { session_id: sessionId, text, ...this.profileParams() }
      // Legacy gateways stage images separately and reject the newer attachments field.
      const admission = (async () => {
        try {
          await this.request('prompt.submit', { ...params, ...(images.length ? { attachments: images } : {}) }, 30 * 60_000)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (!images.length || !/attachments/i.test(message) || !/extra inputs|unexpected (?:keyword|parameter|field)|unknown (?:parameter|field)/i.test(message)) throw error
          await this.request('prompt.submit', params, 30 * 60_000)
        }
        onAdmitted?.()
      })()
      // Completion can arrive before the admission reply; both paths mark the attachments admitted.
      await Promise.race([admission, done.then(() => undefined)])
      const result = await done
      onAdmitted?.()
      return result
    } finally {
      clearTimeout(timer)
      off()
    }
  }

  /** Close the socket; its close event rejects outstanding operations. */
  close(): void { this.socket.close() }
}
