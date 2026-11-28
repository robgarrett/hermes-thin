import { resolveConfigPath } from './storage.js'

export type CliOptions = { configPath: string; sessionName: string; help: boolean }

export function parseArgs(args: string[]): CliOptions {
  let configPath: string | undefined
  let sessionName: string | undefined
  let help = false

  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    const equalsAt = arg.indexOf('=')
    const flag = equalsAt < 0 ? arg : arg.slice(0, equalsAt)
    const inlineValue = equalsAt < 0 ? undefined : arg.slice(equalsAt + 1)
    if (flag !== '--session' && flag !== '--configPath') throw new Error(`Unknown option: ${arg}`)
    const value = inlineValue ?? args[++index]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    if (flag === '--session') {
      if (sessionName !== undefined) throw new Error('--session may only be specified once')
      sessionName = value
    } else {
      if (configPath !== undefined) throw new Error('--configPath may only be specified once')
      configPath = value
    }
  }

  return { configPath: resolveConfigPath(configPath), sessionName: sessionName ?? 'Hermes Thin', help }
}
