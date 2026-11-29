import { Marked } from 'marked'
import { markedTerminal } from 'marked-terminal'
import type { Colors } from './colors.js'
import { webUrl } from './open.js'

/** Build a terminal renderer with the configured colors and a plain-text fallback. */
export function createMarkdownRenderer(colors: Colors, enabled: boolean): (text: string) => string {
  const plain = (text: string): string => text
  const style = (open: number, close: number) => (text: string): string => enabled ? `\x1b[${open}m${text}\x1b[${close}m` : text
  // Override the renderer defaults so output follows this application's color settings.
  const parser = new Marked(markedTerminal({
    firstHeading: colors.heading1, heading: colors.heading, code: colors.markdownCode,
    codespan: colors.markdownCode, link: colors.markdownLink, href: colors.markdownLink,
    blockquote: colors.markdownQuote, strong: style(1, 22), em: style(3, 23), del: style(9, 29),
    html: plain, hr: plain, listitem: plain, table: plain, paragraph: plain, text: plain,
    hyperlinks: false, emoji: false, showSectionPrefix: false, tableOptions: { style: { head: [], border: [] } }
  }, { sheet: {} }))
  // Code uses a single configured color; links become terminal hyperlinks only for safe web URLs.
  parser.use({ renderer: {
    code(token) { return `${colors.markdownCode(token.text)}\n\n` },
    link(token) {
      const label = this.parser.parseInline(token.tokens)
      let url: string
      try { url = webUrl(token.href) } catch { return `${label} (${token.href.replace(/\p{Cc}/gu, '')})` }
      const text = label === url ? label : `${label} (${url})`
      return enabled ? `\x1b]8;;${url}\x1b\\${colors.markdownLink(text)}\x1b]8;;\x1b\\` : text
    }
  } })
  return text => (parser.parse(text, { async: false }) as string).replace(/\n+$/, '')
}
