import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const codes: Record<string, number> = {
  black: 30, red: 31, green: 32, yellow: 33, darkYellow: 33, blue: 34, magenta: 35, cyan: 36, white: 37,
  brightBlack: 90, brightRed: 91, brightGreen: 92, brightYellow: 93, brightBlue: 94,
  brightMagenta: 95, brightCyan: 96, brightWhite: 97
}
const defaults = { sessionTitle: 'magenta', command: 'green', activity: 'darkYellow', gatewayStatus: 'green', profileStatus: 'cyan', modelStatus: 'brightCyan', projectStatus: 'brightYellow', heading: 'cyan', heading1: 'brightCyan',
  markdownCode: 'yellow', markdownLink: 'blue', markdownQuote: 'brightBlack' }

export type Colors = Record<keyof typeof defaults, (text: string) => string>
/** Load user color preferences, creating a default configuration only when none exists. */
export async function loadColors(dataDir: string, enabled: boolean): Promise<Colors> {
  const path = join(dataDir, 'config.json')
  try {
    await writeFile(path, `${JSON.stringify({ showHistoryOnResume: true, colors: defaults }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const config: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid config file: ${path}`)
  const colors = 'colors' in config ? config.colors : {}
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) throw new Error(`Invalid colors in ${path}`)
  // Missing keys retain their defaults, so older configuration files remain usable.
  const configured = colors as Record<string, unknown>
  // Every formatter honors the caller's terminal/color capability decision.
  function color(key: keyof typeof defaults): (text: string) => string {
    const value = key in configured ? configured[key] : defaults[key]
    if (typeof value !== 'string' || (value !== 'none' && !Object.hasOwn(codes, value))) {
      throw new Error(`Invalid color for ${key} in ${path}.`)
    }
    return text => enabled && value !== 'none' ? `\x1b[${codes[value]}m${text}\x1b[39m` : text
  }
  return { sessionTitle: color('sessionTitle'), command: color('command'), activity: color('activity'),
    gatewayStatus: color('gatewayStatus'), profileStatus: color('profileStatus'), modelStatus: color('modelStatus'), projectStatus: color('projectStatus'), heading: color('heading'),
    heading1: color('heading1'), markdownCode: color('markdownCode'), markdownLink: color('markdownLink'),
    markdownQuote: color('markdownQuote') }
}

/** Read the automatic transcript display preference; older configurations default to enabled. */
export async function loadHistoryOnResume(dataDir: string): Promise<boolean> {
  const path = join(dataDir, 'config.json')
  const config: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid config file: ${path}`)
  if (!('showHistoryOnResume' in config)) return true
  if (typeof config.showHistoryOnResume !== 'boolean') throw new Error(`Invalid showHistoryOnResume in ${path}.`)
  return config.showHistoryOnResume
}
