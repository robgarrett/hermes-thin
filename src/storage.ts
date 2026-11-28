import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { NativeAuth } from './auth.js'

export type SavedGateway = { name: string; url: string; provider: string; mode: 'browser' | 'token'; profile?: string }
export function gatewaySessionKey(gateway: SavedGateway): string {
  return gateway.profile ? `${gateway.url}#profile=${encodeURIComponent(gateway.profile)}` : gateway.url
}
export type SessionRecord = {
  version: 1
  name: string
  createdAt: string
  activeGateway?: string
  gatewaySessions?: Record<string, string>
  gatewayTitles?: Record<string, string>
}

export function resolveConfigPath(input?: string): string {
  if (!input) return join(homedir(), '.hermes-thin')
  const expanded = input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input
  return isAbsolute(expanded) ? expanded : resolve(expanded)
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function sessionFilename(name: string): string {
  if (!name.trim() || name.length > 128 || Array.from(name).some(char => char.charCodeAt(0) < 32)) {
    throw new Error('Session name must be 1–128 printable characters.')
  }
  return `${createHash('sha256').update(name).digest('hex')}.json`
}

export function createStorage(dataDir: string) {
  const sessionsDir = join(dataDir, 'sessions')
  const statePath = join(dataDir, 'state.json')
  const authPath = join(dataDir, 'auth.json')

  return {
    dataDir,
    sessionsDir,
    async initialize(): Promise<void> {
      await mkdir(dataDir, { recursive: true, mode: 0o700 })
      await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
    },
    async loadGateways(): Promise<SavedGateway[]> {
      let content: string
      try {
        content = await readFile(statePath, 'utf8')
      } catch (error) {
        if (isMissing(error)) return []
        throw error
      }

      const state: unknown = JSON.parse(content)
      if (typeof state !== 'object' || state === null || !('version' in state)) {
        throw new Error(`Unsupported state file: ${statePath}`)
      }
      if (state.version === 1) {
        if (!('gateway' in state) || state.gateway === null) return []
        const gateway = state.gateway
        if (typeof gateway !== 'object' || !('url' in gateway) || typeof gateway.url !== 'string' ||
            !('provider' in gateway) || typeof gateway.provider !== 'string') {
          throw new Error(`Invalid gateway in ${statePath}`)
        }
        return [{ name: new URL(gateway.url).host, url: gateway.url, provider: gateway.provider,
          mode: gateway.provider === 'session-token' || gateway.provider === 'loopback' ? 'token' : 'browser' }]
      }
      if (state.version !== 2 || !('gateways' in state) || !Array.isArray(state.gateways)) {
        throw new Error(`Unsupported state file: ${statePath}`)
      }
      for (const gateway of state.gateways) {
        if (typeof gateway !== 'object' || gateway === null ||
            typeof gateway.name !== 'string' || typeof gateway.url !== 'string' ||
            typeof gateway.provider !== 'string' || !['browser', 'token'].includes(gateway.mode) ||
            ('profile' in gateway && (typeof gateway.profile !== 'string' || !gateway.profile))) {
          throw new Error(`Invalid gateway in ${statePath}`)
        }
      }
      return state.gateways as SavedGateway[]
    },
    async saveGateways(gateways: SavedGateway[]): Promise<void> {
      const temporaryPath = join(dataDir, `.state-${process.pid}-${randomUUID()}.tmp`)
      try {
        await writeFile(temporaryPath, `${JSON.stringify({ version: 2, gateways }, null, 2)}\n`, { mode: 0o600 })
        await rename(temporaryPath, statePath)
      } catch (error) {
        await rm(temporaryPath, { force: true })
        throw error
      }
    },
    async loadAuths(): Promise<Record<string, NativeAuth>> {
      let content: string
      try {
        content = await readFile(authPath, 'utf8')
      } catch (error) {
        if (isMissing(error)) return {}
        throw error
      }
      const stored: unknown = JSON.parse(content)
      const auths = typeof stored === 'object' && stored !== null && 'version' in stored && stored.version === 2 &&
        'tokens' in stored ? stored.tokens : stored
      if (typeof auths !== 'object' || auths === null) {
        throw new Error(`Invalid auth file: ${authPath}`)
      }
      const tokens = 'gatewayUrl' in auths && typeof auths.gatewayUrl === 'string'
        ? { [auths.gatewayUrl]: auths } : auths
      for (const [url, auth] of Object.entries(tokens)) {
        if (typeof auth !== 'object' || auth === null ||
            !('gatewayUrl' in auth) || auth.gatewayUrl !== url ||
            !('accessToken' in auth) || typeof auth.accessToken !== 'string' ||
            !('refreshToken' in auth) || typeof auth.refreshToken !== 'string' ||
            !('expiresAt' in auth) || typeof auth.expiresAt !== 'number' ||
            !('provider' in auth) || typeof auth.provider !== 'string') {
          throw new Error(`Invalid auth file: ${authPath}`)
        }
      }
      return tokens as Record<string, NativeAuth>
    },
    async saveAuths(tokens: Record<string, NativeAuth>): Promise<void> {
      const temporaryPath = join(dataDir, `.auth-${process.pid}-${randomUUID()}.tmp`)
      try {
        await writeFile(temporaryPath, `${JSON.stringify({ version: 2, tokens }, null, 2)}\n`, { mode: 0o600 })
        await rename(temporaryPath, authPath)
      } catch (error) {
        await rm(temporaryPath, { force: true })
        throw error
      }
    },
    async openSession(name: string): Promise<SessionRecord> {
      const filename = sessionFilename(name)
      const path = join(sessionsDir, filename)
      try {
        const record: unknown = JSON.parse(await readFile(path, 'utf8'))
        if (typeof record !== 'object' || record === null || !('version' in record) || record.version !== 1 ||
            !('name' in record) || record.name !== name || !('createdAt' in record) || typeof record.createdAt !== 'string') {
          throw new Error(`Invalid session file: ${path}`)
        }
        if ('activeGateway' in record && typeof record.activeGateway !== 'string') throw new Error(`Invalid session file: ${path}`)
        if ('gatewaySessions' in record && (typeof record.gatewaySessions !== 'object' || record.gatewaySessions === null ||
            Object.values(record.gatewaySessions).some(value => typeof value !== 'string'))) {
          throw new Error(`Invalid session file: ${path}`)
        }
        if ('gatewayTitles' in record && (typeof record.gatewayTitles !== 'object' || record.gatewayTitles === null ||
            Object.values(record.gatewayTitles).some(value => typeof value !== 'string'))) {
          throw new Error(`Invalid session file: ${path}`)
        }
        return record as SessionRecord
      } catch (error) {
        if (!isMissing(error)) throw error
      }
      const record: SessionRecord = { version: 1, name, createdAt: new Date().toISOString() }
      await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      return record
    },
    async listSessions(gatewayUrl: string): Promise<SessionRecord[]> {
      const records: SessionRecord[] = []
      for (const filename of await readdir(sessionsDir)) {
        if (!/^[0-9a-f]{64}\.json$/.test(filename)) continue
        const value: unknown = JSON.parse(await readFile(join(sessionsDir, filename), 'utf8'))
        if (typeof value !== 'object' || value === null || !('name' in value) || typeof value.name !== 'string' ||
            sessionFilename(value.name) !== filename) {
          throw new Error(`Invalid session file: ${join(sessionsDir, filename)}`)
        }
        const record = await this.openSession(value.name)
        if (record.gatewaySessions?.[gatewayUrl]) records.push(record)
      }
      return records.sort((left, right) => left.name.localeCompare(right.name))
    },
    async saveSession(record: SessionRecord): Promise<void> {
      const filename = sessionFilename(record.name)
      const path = join(sessionsDir, filename)
      const temporaryPath = join(sessionsDir, `.${filename}-${randomUUID()}.tmp`)
      try {
        await writeFile(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
        await rename(temporaryPath, path)
      } catch (error) {
        await rm(temporaryPath, { force: true })
        throw error
      }
    },
    async assertSessionNameAvailable(name: string, currentName: string, gatewayUrl: string): Promise<void> {
      if (name === currentName) return
      let content: string
      try {
        content = await readFile(join(sessionsDir, sessionFilename(name)), 'utf8')
      } catch (error) {
        if (isMissing(error)) return
        throw error
      }
      const target: unknown = JSON.parse(content)
      if (typeof target !== 'object' || target === null || !('name' in target) || target.name !== name) {
        throw new Error(`Invalid session file for "${name}".`)
      }
      if ('gatewaySessions' in target && (typeof target.gatewaySessions !== 'object' || target.gatewaySessions === null)) {
        throw new Error(`Invalid session file for "${name}".`)
      }
      if ('gatewaySessions' in target && typeof target.gatewaySessions === 'object' && target.gatewaySessions !== null &&
          gatewayUrl in target.gatewaySessions) {
        throw new Error(`Local session "${name}" already has a conversation on this gateway. Choose another title.`)
      }
    },
    async moveGatewaySession(record: SessionRecord, newName: string, gatewayUrl: string, title: string): Promise<SessionRecord> {
      const storedId = record.gatewaySessions?.[gatewayUrl]
      if (!storedId) throw new Error('No saved gateway session to rename.')
      const activeGatewayUrl = gatewayUrl.split('#profile=')[0]!
      await this.assertSessionNameAvailable(newName, record.name, gatewayUrl)
      if (newName === record.name) {
        const updated = { ...record, gatewayTitles: { ...record.gatewayTitles, [gatewayUrl]: title } }
        await this.saveSession(updated)
        return updated
      }
      const target = await this.openSession(newName)
      const moved: SessionRecord = {
        ...target, activeGateway: activeGatewayUrl,
        gatewaySessions: { ...target.gatewaySessions, [gatewayUrl]: storedId },
        gatewayTitles: { ...target.gatewayTitles, [gatewayUrl]: title }
      }
      const remainingSessions = { ...record.gatewaySessions }
      const remainingTitles = { ...record.gatewayTitles }
      delete remainingSessions[gatewayUrl]
      delete remainingTitles[gatewayUrl]
      const source: SessionRecord = {
        ...record, activeGateway: record.activeGateway === activeGatewayUrl ? undefined : record.activeGateway,
        gatewaySessions: remainingSessions, gatewayTitles: remainingTitles
      }
      await this.saveSession(moved)
      await this.saveSession(source)
      return moved
    }
  }
}
