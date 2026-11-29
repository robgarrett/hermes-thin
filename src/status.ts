import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Writable } from 'node:stream'

type State = 'idle' | 'working' | 'done' | 'blocked' | 'error'
type StatusEnv = { HERDR_ENV?: string; HERDR_PANE_ID?: string; HERDR_SOCKET_PATH?: string; HERDR_BIN_PATH?: string }
type Session = { name: string; configPath: string; gateway?: string; profile?: string; entryPath: string }

/** Report terminal activity through OSC 7501 and, when available, the Herdr pane socket. */
export function createStatusReporter(output: Writable & { isTTY?: boolean }, env: StatusEnv = process.env) {
  const enabled = env.HERDR_ENV === '1' && Boolean(env.HERDR_PANE_ID && env.HERDR_SOCKET_PATH && env.HERDR_BIN_PATH)
  const pane = env.HERDR_PANE_ID
  let seq = 0
  let id = 0
  let current: State = 'idle'
  let session: Session | undefined
  let pending: Record<string, unknown> | undefined
  let worker: Promise<void> | undefined
  let closed = false
  let started = false
  const base = { pane_id: pane, source: 'custom:hermes-thin', agent: 'hermes-thin' }
  // A timestamp-based sequence reduces stale updates across process restarts.
  function nextSeq(): number { seq = Math.max(seq + 1, Date.now() * 1000); return seq }
  // Socket reporting is best effort and bounded so a missing Herdr server cannot stall chat.
  function send(method: string, params: Record<string, unknown>): Promise<void> {
    if (!enabled || !env.HERDR_SOCKET_PATH) return Promise.resolve()
    return new Promise(resolve => {
      const socket = createConnection(env.HERDR_SOCKET_PATH!)
      const finish = () => { socket.destroy(); resolve() }
      socket.setTimeout(400, finish)
      socket.once('error', finish)
      socket.once('data', finish)
      socket.once('close', resolve)
      socket.once('connect', () => socket.write(`${JSON.stringify({ id: `hermes-thin-${++id}`, method, params })}\n`))
    })
  }
  // Build a stable session identity and a resume command scoped to the selected gateway/profile.
  function reportParams(): Record<string, unknown> {
    const params: Record<string, unknown> = { ...base, seq: nextSeq(), state: current === 'done' || current === 'error' ? 'idle' : current }
    if (current === 'blocked') params.message = 'Waiting for browser sign-in'
    if (session) {
      const argv = ['node', session.entryPath, '--session', session.name, '--configPath', session.configPath]
      if (session.gateway) argv.push('--gateway', session.gateway, `--profile=${session.profile ?? ''}`)
      // Herdr rejects unsafe or oversized resume arguments; still report state when resume is invalid.
      const valid = Boolean(session.entryPath) && argv.length <= 64 && Buffer.byteLength(argv.join(' ')) <= 8192 && argv.every(arg => !/['\p{Cc}]/u.test(arg))
      if (valid) {
        params.resume_argv = argv
        params.agent_session_id = `thin-${createHash('sha256').update(JSON.stringify([session.configPath, session.gateway, session.profile, session.name])).digest('hex')}`
      }
    }
    return params
  }
  // Keep only the latest pending state while a socket request is in flight.
  function schedule(): void {
    if (!enabled || closed) return
    pending = reportParams()
    if (!worker) {
      worker = (async () => {
        while (pending && !closed) {
          const next = pending
          pending = undefined
          await send('pane.report_agent', next)
        }
      })().finally(() => { worker = undefined; if (pending && !closed) schedule() })
    }
  }
  return {
    setSession(value: Session): void { session = value; if (started) schedule() },
    report(state: State, title?: string): void {
      if (closed) return
      current = state
      started = true
      if (output.isTTY) {
        const encodedTitle = title ? `:title=${Buffer.from(title).toString('base64')}` : ''
        output.write(`\x1b]7501;state=${state}:app=hermes-thin${encodedTitle}\x1b\\`)
      }
      schedule()
    },
    /** Clear terminal status and release Herdr ownership after any in-flight report. */
    async close(): Promise<void> {
      if (closed) return worker
      closed = true
      pending = undefined
      if (output.isTTY) output.write('\x1b]7501;state=clear:app=hermes-thin\x1b\\')
      await worker
      await send('pane.release_agent', { ...base, seq: nextSeq() })
    }
  }
}
