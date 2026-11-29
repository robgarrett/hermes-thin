import { spawn } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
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

async function buildInfo() {
  const packageInfo = JSON.parse(await readFile('package.json', 'utf8'))
  await writeFile('dist/build-info.json', `${JSON.stringify({ version: packageInfo.version, year: new Date().getFullYear() })}\n`)
}

function launch() {
  const startIndex = process.argv.indexOf('start')
  const appArgs = process.argv.slice(startIndex + 1).filter(arg => arg !== '--')
  return run(process.execPath, ['dist/index.js', ...appArgs])
}

export function publish() {
  const publishIndex = process.argv.indexOf('publish')
  const publishArgs = process.argv.slice(publishIndex + 1).filter(arg => arg !== '--')
  return run(npmCommand, ['publish', '--access', 'public', ...publishArgs])
}

export const build = series(clean, lint, compile, buildInfo)
export const start = series(build, launch)
