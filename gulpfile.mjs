import { spawn } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { series } from 'gulp'

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'

function run(command, args) {
  return spawn(command, args, { stdio: 'inherit' })
}

export function clean() {
  return rm('dist', { recursive: true, force: true })
}

function lint() {
  return run(npmCommand, ['run', 'lint'])
}

function compile() {
  return run(npmCommand, ['run', 'compile'])
}

function launch() {
  const startIndex = process.argv.indexOf('start')
  const appArgs = process.argv.slice(startIndex + 1).filter(arg => arg !== '--')
  return run(process.execPath, ['dist/index.js', ...appArgs])
}

export const build = series(clean, lint, compile)
export const start = series(build, launch)
