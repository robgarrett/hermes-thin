import { Marked } from 'marked'
import { markedTerminal } from 'marked-terminal'
import type { Colors } from './colors.js'

export function createMarkdownRenderer(colors: Colors, enabled: boolean): (text: string) => string {
  const plain = (text: string): string => text
  const style = (open: number, close: number) => (text: string): string => enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text
  const parser = new Marked(markedTerminal({
    firstHeading: colors.heading1, heading: colors.heading, code: colors.markdownCode,
    codespan: colors.markdownCode, link: colors.markdownLink, href: colors.markdownLink,
    blockquote: colors.markdownQuote, strong: style(1, 22), em: style(3, 23), del: style(9, 29),
    html: plain, hr: plain, listitem: plain, table: plain, paragraph: plain, text: plain,
    hyperlinks: false, emoji: false, showSectionPrefix: false, tableOptions: { style: { head: [], border: [] } }
  }, { sheet: {} }))
  parser.use({ renderer: { code(token) { return `${colors.markdownCode(token.text)}\n\n` } } })
  return text => (parser.parse(text, { async: false }) as string).replace(/\n+$/, '')
}
