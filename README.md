# Hermes Thin

A small TypeScript terminal client for chatting with a remote Hermes gateway over its JSON-RPC WebSocket.

Licensed under the [MIT License](LICENSE).

## Getting started

Requires Node.js 22.12 or later.

Run the published client with:

```sh
npx @robgarrett/hermes-thin
```

Or install it globally with `npm install -g @robgarrett/hermes-thin`, then run `hermes-thin`.

To run from a checkout:

```sh
npm install
npm start
```

At the prompt, run `.login https://hermes.example.com`, complete sign-in in your browser, and enter a message. Replace the example URL with your gateway's URL. For development, `npm run dev` starts the TypeScript client directly.

## ACP editor integration

Hermes Thin can act as an [Agent Client Protocol](https://agentclientprotocol.com/) agent for an ACP-compatible editor. The editor starts Hermes Thin locally over standard input and output; Hermes Thin connects to your remote Hermes gateway over its authenticated WebSocket. Hermes itself does not need to expose ACP over the network.

First, run `hermes-thin` in a terminal and sign in with `.login`. Then configure your editor to launch this command and arguments (the exact configuration format depends on the editor):

```json
{
  "command": "hermes-thin",
  "args": ["--acp", "--gateway", "home"]
}
```

Use the name of a saved gateway for `home`. You can omit `--gateway` to use the active gateway from the selected local session, or the only saved gateway. `--profile <name>`, `--session <name>` and `--configPath <path>` also work; `--session` selects the local gateway preference, not an existing ACP conversation. The saved gateway profile is used unless overridden. Token-based gateways need the same `HERMES_SESSION_TOKEN` or gateway-specific environment variable as the terminal client, provided to the editor process.

Each new ACP session creates a separate remote conversation. ACP session reload reconnects to the same gateway, profile, and durable conversation and replays available text, reasoning, and tool history to the editor. The editor must use the original workspace path. ACP model and profile selection remain startup options. Text responses, reasoning, tool activity, cancellation and gateway approval prompts are forwarded to the editor. Images in prompts are uploaded to the gateway; local text file references are read through the editor's `fs/read_text_file` capability and uploaded. Other resource links are sent as URLs.

The editor workspace and remote Hermes machine have separate filesystems. The editor's working directory is not mapped to a remote directory, and remote tools do not automatically read or edit local workspace files. Client-provided MCP servers and additional workspace directories are not supported. Gateway requests for clarification, secrets, sudo, and desktop-specific actions are also not supported by this bridge.

## Commands

| Command | Action |
| --- | --- |
| `.activity [on\|off]` | Toggle or set reasoning and tool activity display. |
| `.attach <local path>` | Queue a local file or image for the next message. |
| `.attachments` | List attachments queued for the current session. |
| `.bye` | Exit the client. |
| `.detach <number\|all>` | Remove queued attachments. |
| `.download <path> [--to <local file>]` | Download a remote file or image. |
| `.exit` | Exit the client. |
| `.file <path>` | Display a remote text file. |
| `.help` | Show available commands. |
| `.history [text]` | Show the current conversation or search its messages. |
| `.login` | List saved gateways and mark the active gateway with `*`. |
| `.login <url>` | Add and sign in to a gateway. |
| `.login <name> <url>` | Add a gateway with a chosen name. |
| `.login <name>` | Reauthenticate a saved gateway. |
| `.logout <name>` | Forget a gateway. |
| `.model` | List available models, with `*` marking the active one. |
| `.model <name>` | Select a model for the current session. |
| `.paste` | Queue a PNG image from the clipboard. |
| `.profile` | List profiles for the active gateway, with `*` marking the active one. |
| `.profile <name>` | Select a profile. |
| `.project` | List projects and their folders on the current gateway and profile. |
| `.project create <name>` | Create a remote Hermes project. |
| `.project add-folder <project> <remote path>` | Add a remote folder to a project. |
| `.project use <project>` | Associate the current session with a project. |
| `.quit` | Exit the client. |
| `.session` | List sessions for the active gateway and profile. |
| `.session <name>` | Switch to or create a named session. |
| `.status` | Show the active gateway, profile, model, session, and associated project. |
| `.use <name>` | Select a gateway. |
| `.version` | Show the opening header. |

## Gateways and sign-in

Add a gateway by URL, or give it a name:

```text
.login https://hermes.example.com
.login home https://hermes.example.com
```

`.login` lists saved gateways, with `*` marking the active one. Use `.use <name>` to select a gateway, `.login <name>` to reauthenticate, and `.logout <name>` to forget it. Logging in also selects the gateway.

Gateway selection is saved per local session. If a session has no selection and multiple gateways are saved, startup lists their names; use `.use <name>` to choose one.

Hermes chooses the sign-in provider or displays its own chooser. The client reads `/api/status` to determine the sign-in flow:

- **Browser sign-in:** A gateway advertising `native_pkce` opens your browser.
- **Session token:** Set `HERMES_SESSION_TOKEN`, or a gateway-specific variable such as `HERMES_SESSION_TOKEN_HOMELAB` for a gateway named `homelab`. Environment tokens are not saved to disk.

At startup and after changing gateways, profiles, sessions, or models, the app shows the active gateway, profile, and model. After switching profiles, sessions, or models, it also shows the session and associated project when available. If the gateway is unavailable, it shows what it can determine and reports the connection error.

## Profiles and models

- `.profile` lists profiles on the active gateway; `.profile <name>` switches profiles. The choice is saved per gateway.
- `.model` shows the active gateway, profile, and model, then lists available models; `.model <name>` switches the current chat session's model. An asterisk marks the active selection.

If multiple providers offer the same model, use `.model <provider>:<model>`. If the gateway requests confirmation, rerun the command with `--confirm`.

## Sessions and chat

The default session is **Hermes Thin**. The prompt shows its name, for example `Hermes Thin>`. When the session belongs to a project, the prompt shows the project and session, for example `My Project/Hermes Thin>`. Type a message and press Enter to chat with the active gateway.

Use `.session` to list sessions saved for the current gateway and profile. Switching sessions displays the gateway, profile, model, session, and associated project when available. The current session is marked with `*`. Use `.session <name>` to switch to a saved conversation or select a new name; names can contain spaces. A new conversation is created when you send its first message.

Switching gateways or profiles selects the `Hermes Thin` session. Each gateway and profile keeps a separate conversation for that name. Use `.session <name>` afterward to select another session.

### Renaming and resuming

Use `/title New Name` to rename the current conversation. Its remote session ID stays the same, and the prompt changes to `New Name>`.

- Relaunch with `--session "New Name"` to resume the renamed conversation.
- Relaunch with the old name to start a new conversation on that gateway and profile. Conversations on other gateways retain their lookup names.
- An existing conversation with the requested title on the same gateway and profile prevents the rename.

The client saves the gateway's durable session ID and displays available conversation history when resuming in a terminal. Set `showHistoryOnResume` to `false` in `config.json` to turn off this automatic display; `.history` remains available. Use `.history` to display it again or `.history <text>` to filter messages case-insensitively. If an older saved runtime ID can no longer be found, it reports that a new conversation was started. Previous `thin-default` conversations remain accessible with `--session "thin-default"` or `.session thin-default`.

### Input and output

- Use the **up and down arrows** to browse messages and commands from the current app run. History starts fresh after relaunch.
- Press **Tab** to complete a dot command; press it again to see multiple matches.
- Use your terminal's copy and paste shortcuts. In terminals supporting bracketed paste, multi-line text appears as a placeholder and is sent as one message with its line breaks intact.

Responses render as terminal Markdown, including headings, emphasis, lists, links, tables, and code blocks. The completed response is formatted after it arrives; activity remains visible while Hermes works. HTTP and HTTPS links are clickable in terminals that support hyperlinks.

### Interrupt, steer, and gateway questions

While Hermes is working, press **Ctrl+C** to request an interrupt. You can also type a correction and press Enter to steer the current turn; the gateway determines whether it can accept the correction. Steering requires gateway support and is not automatically retried.

When the gateway asks for approval or clarification, answer the prompt in the terminal. Approval defaults to deny. Supported sudo, secret, and vault prompts hide your input. A gateway-withdrawn request is cancelled locally. These prompts require an interactive terminal.

### Activity

Reasoning, thinking, status, tool, skill, and subagent events are displayed by default when the gateway sends them. Use `.activity` to toggle the display, or `.activity on` and `.activity off` to set it explicitly. The setting lasts until the app exits.

### Hermes slash commands

Enter Hermes commands as `/name [args]`. Most are sent to the gateway through `slash.exec`, with `command.dispatch` used when needed. `/model` works like `.model`, and `/quit` or `/exit` closes the client.

The client prints command output and submits expanded skill and send directives to the current conversation. Commands requiring a dedicated TUI interaction may be refused; prefill directives are shown as drafts to copy and edit. `/title` uses the gateway's revision-checked rename operation, or `session.title` on older gateways without revisions.

## Projects

Projects are stored by Hermes on the current gateway and profile. List projects, create one, add a folder on the **remote gateway machine**, and move the current conversation into it:

```text
.project
.project create "My Project"
.project add-folder "My Project" "/home/hermes/My Project"
.project use "My Project"
```

Quote names or paths containing spaces. Projects can also be selected by their slug or ID. The first folder added becomes the project's primary folder; additional folders are listed but do not replace the primary folder. Use an absolute remote path or a path beginning with `~/`. The path is registered with Hermes; the gateway may not verify that it exists until the session uses it.

`.project use` changes the current session's remote working directory to the project's primary folder. An existing conversation keeps its session ID and history; a new session starts in that folder. The gateway stores the workspace with the conversation so it follows the session when resumed. Other gateway/profile sessions remain separate. The gateway must support project operations and workspace changes, and it may reject a move if the session is busy or the remote folder is unavailable. ACP sessions are managed separately and are not affected by these terminal commands.

## Files and images

### Send attachments

Queue a local file or image, then send a message:

```text
.attach /path/to/report.pdf
.attach '/path/My File.jpg'
.attach /path/My\ File.jpg
```

`.attachments` lists the queue. Use `.detach <number>` or `.detach all` to remove items. Each attachment can be up to 10 MiB. Queues are kept in memory separately for each gateway, profile, and session, and clear once the gateway accepts the message.

To attach a clipboard PNG, use `.paste` or **Ctrl+V**. This requires macOS or Linux with `wl-paste` on Wayland or `xclip` on X11. If the terminal intercepts the shortcut or the clipboard contains a file, use `.attach` with its local path. Attachment support depends on the gateway version and model.

### View and download files

Use `.file /remote/path.txt` to display a remote text file. The preview uses the active session when available and reports truncation. Binary previews and Desktop preview windows are not supported; some older gateways lack the text preview endpoint.

Use `.download` for generated images and other files:

```text
.download /remote/path/image.png
.download /remote/path/report.pdf --to ~/Downloads/report.pdf
```

Without `--to`, the file is saved in the local directory where you started the app. Hermes `MEDIA:` paths are accepted. Paths may contain spaces; quote a path if needed. Existing local files are never overwritten.

Downloads use the selected gateway, profile, and current session. If the session download endpoint returns 404, the client tries older file endpoints and, for images, the media endpoint. If all routes fail, the error lists their HTTP statuses. Gateway access rules apply, and a file inside a separate agent container may not be visible to the gateway.

## Herdr integration

The client emits OSC 7501 status in a terminal, allowing Herdr Core to show when it is working, done, waiting for browser sign-in, or encounters an error.

In Herdr TUI, the client also reports state and a resume command over the pane socket when `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_BIN_PATH`, and `HERDR_SOCKET_PATH` are set. The command restores the session, gateway, profile, and data directory after a Herdr server restart, and is updated when the session changes.

Resume requires Herdr 0.9.2 or later, `node` on `PATH`, and the built app to remain in place. Herdr does not accept resume arguments containing apostrophes or control characters. Environment-supplied gateway tokens must be available again after restart. Socket errors do not interrupt chat, and the client releases the pane on exit.

## Configuration and local data

App data is stored in `~/.hermes-thin` by default:

| File | Contents |
| --- | --- |
| `config.json` | Display and color settings. |
| `state.json` | Named gateway registry and selected profiles. |
| `auth.json` | Browser sign-in tokens, stored with owner-only file permissions. |
| `sessions/` | Local session records, gateway session IDs, and active gateways. |
| `acp-sessions/` | ACP session IDs and their remote gateway, profile, and workspace mapping. |

Existing single-gateway files are read and migrated when the registry is next saved. Use `--configPath <path>` to select another data directory; relative paths resolve from the current directory and `~/` expands to your home directory.

### Colors

The app creates `config.json` on first launch. Its defaults are:

```json
{
  "showHistoryOnResume": true,
  "colors": {
    "sessionTitle": "magenta",
    "command": "green",
    "activity": "darkYellow",
    "gatewayStatus": "green",
    "profileStatus": "cyan",
    "modelStatus": "brightCyan",
    "projectStatus": "brightYellow",
    "heading1": "brightCyan",
    "heading": "cyan",
    "markdownCode": "yellow",
    "markdownLink": "blue",
    "markdownQuote": "brightBlack"
  }
}
```

Available colors are `black`, `red`, `green`, `yellow` (also called `darkYellow`), `blue`, `magenta`, `cyan`, `white`, their `bright` variants such as `brightMagenta`, and `none`. Existing config files can omit new settings to use their defaults. Restart after editing.

Color is disabled for non-terminal output, when `TERM=dumb`, or when `NO_COLOR` is set.

## Startup options

Pass options after `--` when using npm scripts:

```sh
npm start -- --gateway home --profile work --session "My project" --configPath ~/hermes-thin-data
```

| Option | Purpose |
| --- | --- |
| `--acp` | Run the ACP stdio bridge for an editor. |
| `--gateway <name>` | Select a saved gateway by name. |
| `--profile <name>` | Select a profile; the gateway is contacted to validate it. Use `--profile=` for the primary profile. |
| `--session <name>` | Select a session; defaults to `Hermes Thin`. |
| `--configPath <path>` | Select the local data directory. |
| `--help` | Show startup options. |

If `--gateway` is omitted, the session's active gateway is used. Startup options retain the requested session, resuming its conversation for that gateway and profile when available.

## Gateway connection

The client requests a fresh WebSocket ticket for browser sign-in and connects to `/api/ws` using JSON-RPC. It submits prompts and formats responses after they complete. Supported terminal requests include approval, clarification, sudo, secret, and selected vault prompts; desktop-specific requests remain unsupported.

If a connection drops during a turn, Hermes Thin attempts to reconnect and resume the same durable session. It never automatically resends the prompt. If Hermes reports an in-flight response, the recovered partial text and its status are shown; live streaming is not reattached, so use `.history` to check the final result. If the gateway cannot confirm the outcome, inspect the conversation before resending. Reconnection depends on the gateway remaining available and supporting session resume.

## Build

```sh
npm run build
npm start
```

`npm run build` runs the Gulp sequence `clean → lint → compile`, then records the package version and build year for the startup banner. `npm start` runs that same build sequence, then launches the app. Startup options still work with `npm start -- --session "work chat" --configPath ~/hermes-thin-data`.

Use `npm run lint` to check the TypeScript source and `npm run clean` to remove compiled output from `dist/` individually.
Use `npm test` to build and run the automated suite. Gateway and authentication tests use local mocks and do not connect to a real Hermes gateway. The interactive terminal test uses Python 3’s `pty` module and is skipped if it is unavailable.

## Publishing

Run `npm run release` to publish a public version to npm. The Gulp publish task invokes `npm publish`, whose `prepack` step cleans, lints, and builds the package. Increase the version in `package.json` before publishing a new release. To review the package without publishing, run `npm run release -- --dry-run`.
