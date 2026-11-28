# Hermes Thin

A small TypeScript terminal client for chatting with a remote Hermes gateway over its JSON-RPC WebSocket.

## Getting started

```sh
npm install
npm start
```

At the prompt, run `.login https://hermes.example.com`, complete sign-in in your browser, and enter a message. Replace the example URL with your gateway's URL. For development, `npm run dev` starts the TypeScript client directly.

## Commands

| Command | Action |
| --- | --- |
| `.help` | Show available commands. |
| `.login` | List saved gateways and mark the active gateway with `*`. |
| `.login <url>` | Add and sign in to a gateway. |
| `.login <name> <url>` | Add a gateway with a chosen name. |
| `.login <name>` | Reauthenticate a saved gateway. |
| `.logout <name>` | Forget a gateway. |
| `.use <name>` | Select a gateway. |
| `.profile` | List profiles for the active gateway. |
| `.profile <name>` | Select a profile. |
| `.session` | List sessions for the active gateway and profile. |
| `.session <name>` | Switch to or create a named session. |
| `.model` | Show the current profile and model. |
| `.model <name>` | Select a model for the current session. |
| `.activity [on\|off]` | Toggle or set reasoning and tool activity display. |
| `.open <url>` | Open an HTTP or HTTPS URL in your system browser. |
| `.file <path>` | Display a remote text file. |
| `.download <path> [--to <local file>]` | Download a remote file or image. |
| `.link <path>` | Create a clickable browser download link for a remote file. |
| `.attach <local path>` | Queue a local file or image for the next message. |
| `.paste` | Queue a PNG image from the clipboard. |
| `.attachments` | List attachments queued for the current session. |
| `.detach <number\|all>` | Remove queued attachments. |
| `.exit` | Exit the client. |

## Sessions and chat

Type `.help` for commands. `.login` lists saved gateways, with `*` marking the active one. `.login <gateway-url>` adds a gateway using its host as the name, while `.login <name> <gateway-url>` gives it a name you choose. Run `.login <name>` later to reauthenticate a saved gateway. Hermes selects the sign-in provider or shows its own chooser. `.logout <name>` forgets one gateway. `.use <name>` selects the gateway for chat. Logging in also selects that gateway. `.profile` lists profiles on the active gateway, with `*` marking the selected one; `.profile <name>` switches profiles. The selection is saved per gateway. `.model` shows the current profile and model, and `.model <name>` selects a model. `.session` lists sessions saved by Hermes Thin for the active gateway and profile, with `*` marking the current one. `.session <name>` switches to a saved conversation or selects a new name; names can contain spaces. A new conversation is created when you send its first message.

Type a message at the prompt to send it to the active gateway. `.model` shows the current model for the selected gateway and profile; `.model <model>` switches this chat session to a model. If the same model name appears under multiple providers, use `.model <provider>:<model>`. Model switches are scoped to the active chat session. If the gateway requires confirmation for a model, read its message and rerun the command with `--confirm` to accept.

Use the up and down arrow keys to browse previous entries, including messages and commands, during the current app run. History starts fresh when the app is relaunched.

Use your terminal's normal copy and paste shortcuts. In terminals that support bracketed paste, a multi-line text paste appears as a placeholder in the prompt and is sent as one message with its line breaks intact when you press Enter.

Use `.attach <local path>` to queue a file or image, then send a message to upload it to the active gateway and session. `.attachments` lists the queue; `.detach <number>` or `.detach all` removes items. Each attachment can be up to 10 MiB. Queues are kept in memory separately for each gateway, profile, and session; they clear once the gateway accepts the message. To attach a clipboard PNG, use `.paste` or Ctrl+V. Clipboard image access requires macOS or Linux with `wl-paste` (Wayland) or `xclip` (X11). If a terminal intercepts the shortcut or the clipboard contains a file, use `.attach` with its local path. Gateway and model support for attachments varies by version and model.

Reasoning, thinking, status, tool, skill, and subagent activity sent by the gateway is displayed by default. Use `.activity` to toggle it, or `.activity on` and `.activity off` to set it explicitly. The setting lasts until the app exits. The available detail depends on what the gateway and model emit.

Assistant responses are rendered as terminal Markdown, including headings, emphasis, lists, links, tables, and code blocks. Responses are formatted when complete; activity continues to appear while the gateway is working.

HTTP and HTTPS links in assistant responses are clickable in terminals that support hyperlinks. Use `.open https://example.com` to open a URL in your system browser, or `.file /remote/path.txt` to read a text file from the selected gateway and profile. The file preview uses the active session when available and reports if the gateway truncates it. Binary files and Desktop preview windows are not supported; gateway file-access restrictions apply. Some older gateways may not offer the text preview endpoint.

Use `.download /remote/path/image.png` to save a generated image or other file in the current local directory. `MEDIA:` paths from Hermes are accepted too. To choose a local filename, use `.download /remote/path/report.pdf --to ~/Downloads/report.pdf`. Paths may contain spaces; quote a path if needed. Existing local files are never overwritten. Downloads use the selected gateway, profile, and current session, subject to the gateway's file-access rules and download endpoint availability.

If the session download endpoint returns 404, the client also tries compatible older gateway file endpoints and, for images, the media endpoint. If every route fails, the error lists their HTTP statuses. The gateway must be able to access the path; a file inside a separate agent container may not be visible to it.

When an assistant response contains a `MEDIA:` path, the app also tries to display a clickable browser download link in terminals that support OSC 8 links. Use `.link <remote path>` to create a fresh link for any accessible remote file. The gateway's file-specific ticket expires after about 60 seconds, and clicking the link lets the browser download the file. This requires a gateway that supports browser file tickets; `.download` remains available otherwise.

The client reports its state using OSC 7501 when running in a terminal, so Herdr Core can show whether Hermes Thin is working, done, waiting for browser sign-in, or encountered an error. In Herdr TUI, it also reports state through the pane socket when `HERDR_PANE_ID` and `HERDR_SOCKET_PATH` are present. Socket errors do not interrupt chat. The client clears its status when it exits.

Switching gateways or profiles selects the `Hermes Thin` session. Its conversation is kept separately for each gateway and profile and resumes when you send a message. Use `.session <name>` to select another session afterward.

Hermes slash commands can be entered as `/name [args]`. The client sends most of them to the gateway through `slash.exec` and uses `command.dispatch` when the gateway delegates command resolution. `/title New Name` uses the gateway's revision-checked session rename operation, or `session.title` on older gateways whose snapshots have no revision, so it keeps the same conversation. Text returned by a command is printed; skill and send directives submit their expanded prompt to the same chat session. `/model` works like `.model`, and `/quit` or `/exit` closes the client. Commands that require a dedicated TUI interaction may be refused by the gateway; a prefill directive is shown as a draft for you to copy and edit.

App data lives in `~/.hermes-thin`: `state.json` holds the named gateway registry, `auth.json` holds browser sign-in tokens for each gateway with owner-only file permissions, and `sessions/` holds each local session's gateway session IDs and active gateway. Existing single-gateway files are read and migrated when the registry is next saved.

The prompt shows the active session name, for example `Hermes Thin>`. After `/title New Name`, it shows `New Name>` and moves that gateway's saved conversation to the new local name without changing its remote ID. Relaunch with `--session "New Name"` to resume it. Relaunch with the old name to start a fresh conversation on that gateway; conversations on other gateways keep their old lookup name. The app opens `Hermes Thin` unless you pass `--session "name"`. Existing `thin-default` conversations remain available with `--session "thin-default"` or `.session thin-default`. It saves each gateway's durable `stored_session_id` and resumes it on relaunch, then uses the runtime session ID returned for that connection. If the requested new title already has a saved conversation on the same gateway, `/title` is refused before changing the remote title. Relaunch reports how many messages were restored; if a legacy saved runtime ID can no longer be found, the app reports that it started a new conversation.

Use `--configPath path` to put `state.json` and `sessions/` in another directory. Relative paths resolve from the current directory, and `~/` expands to your home directory. `--help` shows the startup options.

Colors are configured in `~/.hermes-thin/config.json` (or `config.json` in the directory supplied to `--configPath`). The file is created on first launch:

```json
{
  "colors": {
    "sessionTitle": "magenta",
    "command": "green",
    "heading1": "brightCyan",
    "heading": "cyan",
    "markdownCode": "yellow",
    "markdownLink": "blue",
    "markdownQuote": "brightBlack"
  }
}
```

Set any color to `black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, their `bright` variants such as `brightMagenta`, or `none`. Existing config files can omit new settings to use their defaults. Restart the app after editing. Color is disabled when output is not a terminal, `TERM=dumb`, or `NO_COLOR` is set.

Example:

```sh
npm run dev
# In the app: .login https://hermes.example.com
```

The app reads `/api/status` to choose the sign-in flow. A gateway advertising `native_pkce` opens browser sign-in. For a session-token gateway, set `HERMES_SESSION_TOKEN` or a gateway-specific variable such as `HERMES_SESSION_TOKEN_HOMELAB` for a gateway named `homelab`, then run `.login <name> <gateway-url>`. Tokens supplied through environment variables are not saved to a file.

The client requests a fresh WebSocket ticket for browser sign-in and connects to `/api/ws` using the gateway's JSON-RPC frames. It sends `prompt.submit` and formats the response after `message.complete`. Gateway requests for approvals, secrets, and clarifications are not yet handled by this thin client; those turns may fail at the request rather than waiting for input.

For startup options with npm, put them after `--`:

```sh
npm run dev -- --session "work chat" --configPath ~/hermes-thin-data
```

## Build

```sh
npm run build
npm start
```

`npm run build` runs the Gulp sequence `clean → lint → compile`. `npm start` runs that same build sequence, then launches the app. Startup options still work with `npm start -- --session "work chat" --configPath ~/hermes-thin-data`.

Use `npm run lint` to check the TypeScript source and `npm run clean` to remove compiled output from `dist/` individually.
Use `npm test` to build and verify that `/title` moves the lookup name while preserving the conversation under its new title.
