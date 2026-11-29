import { resolveConfigPath } from './storage.js'

export type CliOptions = { configPath: string; sessionName: string; help: boolean; gateway?: string; profile?: string; legacyRestore?: boolean }

export function parseArgs(args: string[]): CliOptions {
  let configPath: string | undefined
  let sessionName: string | undefined
  let help = false
  let gateway: string | undefined
  let profile: string | undefined
  let legacyRestore = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    const equalsAt = arg.indexOf('=')
    const flag = equalsAt < 0 ? arg : arg.slice(0, equalsAt)
    const inlineValue = equalsAt < 0 ? undefined : arg.slice(equalsAt + 1)
    if (!['--session', '--configPath', '--gateway', '--profile', '--restoreGateway', '--restoreProfile'].includes(flag)) throw new Error(`Unknown option: ${arg}`)
    const value = inlineValue ?? args[++index]
    if (value === undefined || (value === '' && flag !== '--profile' && flag !== '--restoreProfile') || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    if (flag === '--session') {
      if (sessionName !== undefined) throw new Error('--session may only be specified once')
      sessionName = value
    } else if (flag === '--configPath') {
      if (configPath !== undefined) throw new Error('--configPath may only be specified once')
      configPath = value
    } else if (flag === '--gateway' || flag === '--restoreGateway') {
      if (gateway !== undefined) throw new Error('--gateway may only be specified once')
      gateway = value
      if (flag === '--restoreGateway') legacyRestore = true
    } else {
      if (profile !== undefined) throw new Error('--profile may only be specified once')
      profile = value
      if (flag === '--restoreProfile') legacyRestore = true
    }
  }

  return { configPath: resolveConfigPath(configPath), sessionName: sessionName ?? 'Hermes Thin', help, gateway, profile, legacyRestore }
}
