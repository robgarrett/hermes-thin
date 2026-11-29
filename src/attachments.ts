import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const maxBytes = 10 * 1024 * 1024
export type Attachment = { name: string; bytes: Buffer; image: boolean; mime?: string }

/** Normalize a path pasted from a terminal without evaluating it as a shell command. */
export function localAttachmentPath(input: string): string {
  let path = input.trim()
  if (path.length >= 2 && ((path.startsWith("'") && path.endsWith("'")) ||
    (path.startsWith('"') && path.endsWith('"')))) path = path.slice(1, -1)
  // Users often paste a quoted path that already contains shell-escaped spaces.
  path = path.replace(/\\([ \t])/g, '$1')
  if (path === '~') return homedir()
  return path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path
}

/** Validate attachment size and identify supported images from their bytes rather than their extension. */
export function attachment(name: string, bytes: Buffer): Attachment {
  if (!bytes.length || bytes.length > maxBytes) throw new Error('Attachment must be between 1 byte and 10 MiB.')
  const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png' :
    bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'image/jpeg' :
    ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')) ? 'image/gif' :
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : undefined
  return { name: basename(name) || 'attachment', bytes, image: Boolean(mime), mime }
}

/** Read one local regular file into the in-memory attachment queue. */
export async function attachFile(path: string): Promise<Attachment> {
  const info = await stat(path)
  if (!info.isFile()) throw new Error('Choose a regular file to attach.')
  if (info.size > maxBytes) throw new Error('Attachment exceeds the 10 MiB limit.')
  return attachment(path, await readFile(path))
}

/** Read a PNG from the local clipboard using the platform clipboard utility. */
export async function clipboardImage(): Promise<Attachment> {
  try {
    // AppleScript returns PNG clipboard data as a hexadecimal «data PNGf…» value.
    if (process.platform === 'darwin') {
      const { stdout } = await exec('osascript', ['-e', 'the clipboard as «class PNGf»'], { maxBuffer: maxBytes * 3, timeout: 5000 })
      const match = /«data PNGf([0-9A-Fa-f]+)»/.exec(stdout)
      if (!match) throw new Error('Clipboard does not contain a PNG image.')
      return attachment('clipboard.png', Buffer.from(match[1], 'hex'))
    }
    // Wayland and X11 expose different clipboard commands; neither sends data to the gateway here.
    if (process.platform === 'linux') {
      const command = process.env.WAYLAND_DISPLAY ? 'wl-paste' : 'xclip'
      const args = command === 'wl-paste' ? ['--no-newline', '--type', 'image/png'] : ['-selection', 'clipboard', '-t', 'image/png', '-o']
      const { stdout } = await exec(command, args, { encoding: 'buffer', maxBuffer: maxBytes, timeout: 5000 })
      return attachment('clipboard.png', stdout)
    }
    throw new Error('Clipboard image paste is unavailable on this platform.')
  } catch (error) {
    throw new Error('Could not read a PNG image from the clipboard. Use .attach <local path> instead.', { cause: error })
  }
}
