/** Parse quoted project names and paths without asking a local shell to interpret them. */
export function projectArguments(input: string): string[] {
  const args: string[] = []
  let value = '', quote = '', started = false
  for (let i = 0; i < input.length; i++) {
    const char = input[i]
    if (char === '\\' && quote !== "'" && i + 1 < input.length) {
      const next = input[i + 1]
      if ((!quote && (/\s/.test(next) || next === '"' || next === "'" || next === '\\')) || (quote && (next === quote || next === '\\'))) { value += next; started = true; i++; continue }
    }
    if (quote) { if (char === quote) quote = ''; else value += char; started = true; continue }
    if (char === '"' || char === "'") { quote = char; started = true; continue }
    if (/\s/.test(char)) { if (started) { args.push(value); value = ''; started = false }; continue }
    value += char; started = true
  }
  if (quote) throw new Error('Unclosed quote in project command.')
  if (started) args.push(value)
  return args
}
