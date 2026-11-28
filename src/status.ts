import { createConnection } from 'node:net'
import type { Writable } from 'node:stream'

type State = 'idle' | 'working' | 'done' | 'blocked' | 'error'
type StatusEnv = { HERDR_PANE_ID?: string; HERDR_SOCKET_PATH?: string; HC_TERMINAL_ID?: string; HC_TERMINAL_SOCKET?: string }

export function createStatusReporter(output: Writable & { isTTY?: boolean }, env: StatusEnv = process.env) {
  const pane = env.HERDR_PANE_ID
  const socketPath = env.HERDR_SOCKET_PATH
  let queue = Promise.resolve()
  let id = 0
  let closed = false
  function send(method: string, params: Record<string, unknown>): void {
    if (!pane || !socketPath) return
    queue = queue.then(() => new Promise<void>(resolve => {
      const socket = createConnection(socketPath)
      const finish = () => { socket.destroy(); resolve() }
      socket.setTimeout(1000, finish)
      socket.once('error', finish)
      socket.once('data', finish)
      socket.once('close', resolve)
      socket.once('connect', () => socket.write(`${JSON.stringify({ id: `hermes-thin-${++id}`, method, params })}\n`))
    }))
  }
  return {
    report(state: State, title?: string): void {
      if (closed) return
      if (output.isTTY) {
        const encodedTitle = title ? `:title=${Buffer.from(title).toString('base64')}` : ''
        output.write(`\x1b]7501;state=${state}:app=hermes-thin${encodedTitle}\x1b\\`)
      }
      send('pane.report_agent', { pane_id: pane, source: 'custom:hermes-thin', agent: 'hermes-thin',
        state: state === 'error' ? 'idle' : state })
    },
    async close(): Promise<void> {
      if (closed) return queue
      closed = true
      if (output.isTTY) output.write('\x1b]7501;state=clear:app=hermes-thin\x1b\\')
      send('pane.release_agent', { pane_id: pane, source: 'custom:hermes-thin', agent: 'hermes-thin' })
      await queue
    }
  }
}
