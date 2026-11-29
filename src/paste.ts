import { randomBytes } from 'node:crypto'
import { Transform } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

const start = '\x1b[200~'
const end = '\x1b[201~'

/** Translate bracketed terminal paste into editable placeholders that expand on submission. */
export function createPasteInput(): { stream: Transform; expand: (text: string) => string } {
  const decoder = new StringDecoder('utf8')
  const pastes = new Map<string, string>()
  let buffer = ''
  let pasting = false
  let pasted = ''
  let number = 0
  const nonce = randomBytes(3).toString('hex')
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      // UTF-8 characters and escape sequences may be split across arbitrary stream chunks.
      buffer += decoder.write(chunk)
      for (;;) {
        const delimiter = pasting ? end : start
        const index = buffer.indexOf(delimiter)
        if (index >= 0) {
          const before = buffer.slice(0, index)
          buffer = buffer.slice(index + delimiter.length)
          if (pasting) {
            pasted += before
            const value = pasted.replace(/\r\n?/g, '\n').replace(/\p{Cc}/gu, char => char === '\n' || char === '\t' ? char : '')
            // A placeholder prevents readline from submitting every pasted line separately.
            if (value.includes('\n')) {
              const marker = `[[paste ${++number}:${nonce}, ${value.split('\n').length} lines]]`
              pastes.set(marker, value)
              this.push(marker)
            } else this.push(value.replace(/\t/g, '    '))
            pasted = ''
          } else pushInput(this, before)
          pasting = !pasting
          continue
        }
        // Keep a possible delimiter prefix until the next chunk instead of passing it to readline.
        let retained = 0
        for (let length = 1; length < delimiter.length && length <= buffer.length; length++) {
          if (buffer.endsWith(delimiter.slice(0, length))) retained = length
        }
        const ready = buffer.slice(0, buffer.length - retained)
        buffer = buffer.slice(buffer.length - retained)
        if (pasting) pasted += ready
        else if (ready) pushInput(this, ready)
        break
      }
      callback()
    },
    flush(callback) {
      const remaining = buffer + decoder.end()
      if (!pasting && remaining) this.push(remaining)
      callback()
    }
  })
  // Ctrl+V outside a bracketed paste requests an image from the local clipboard.
  function pushInput(target: Transform, input: string): void {
    const parts = input.split('\x16')
    for (let index = 0; index < parts.length; index++) {
      if (parts[index]) target.push(parts[index])
      if (index < parts.length - 1) target.emit('clipboard-image')
    }
  }
  // Expand only intact markers; editing or deleting one prevents replacement.
  return { stream, expand: text => {
    for (const [marker, value] of pastes) text = text.replaceAll(marker, () => value)
    return text
  } }
}
