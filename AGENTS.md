# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## Project Overview

Pi coding agent extension project containing extensions and shared utilities. Extensions are registered via `pi.extensions` in package.json. No build step — raw TypeScript is loaded directly by Pi's extension system (`tsconfig.json` has `"noEmit": true`).

## Extensions

- `extensions/tool-permissions` — Intercepts tool calls and checks permissions against claude settings files
- `extensions/ask-user-questions` — Custom TUI component for asking users multiple-choice questions
- `extensions/subagent` — Spawns separate `pi` processes as specialized subagents with isolated context
- `extensions/web` — Combined extension (entry `index.ts`) registering both tools:
  - `webfetch/` — Fetches URLs via Firecrawl `/v2/scrape` (`TOM_FIRECRAWL_API_KEY`, optional `TOM_FIRECRAWL_API_URL`) with direct fetch; an optional `prompt` is answered by Firecrawl's `question` format
  - `websearch/` — Web search via Ollama's API
- `extensions/my-theme` — Custom theme with header, footer (cwd, git branch, context usage, model info), and arrow prompt editor component
- `extensions/file-rollback` — Snapshots working directory state via a per-session shadow git repo (`~/.pi/agent/file-rollback/<projectHash>/<sessionKey>/.git`), supports rolling back via `/tree`, and deletes session shadow dirs inactive for over a month when the extension loads
- `extensions/session-namer` — Auto-names sessions using a small dedicated model via a temporary isolated session
- `extensions/plan` — `/plan [prompt]` plan mode: read-only session (read, bash allowlist, WritePlan/EditPlan) that writes a plan to `.pi/plans/<name>.md`, renders it, and prompts to implement (new session / same session) or update
- `extensions/mcp` — MCP client: connects pi to external MCP servers (stdio + streamable HTTP) via the `@modelcontextprotocol/sdk`, exposing their tools/resources/prompts as pi tools, with full OAuth support
- `extensions/remote` — `/remote connect <target> [path]` runs read/write/edit/bash/ls/find/grep on a remote machine over SSH (ControlMaster multiplexing where supported, plain connections on Windows, key auth); persists across resumes via `remote:session` entries, emits `remote:connected`/`remote:disconnected` so tool-permissions switches its path boundary, merges the remote project's claude settings, and runs its classifier git context remotely
- `extensions/claude-md` — Adds `~/.claude/CLAUDE.md`, `~/.claude/CLAUDE.local.md` and `<cwd>/CLAUDE.local.md` to the system prompt context files, and sends nested `AGENTS.md`/`CLAUDE.md`/`CLAUDE.local.md` files as a message when the read tool reads a file under them
- `extensions/teammates` — Only loads when `tmux` is on PATH. `spawn_teammate` (lead session inside tmux only) splits a tmux pane running a new interactive pi in the same cwd (first teammate beside the lead, later ones stacked below the most recent teammate pane; layout is managed by the extension, not the model), started with `--teammate <base64url {id, address, token}>` and `--session <file>` pointing at a pre-created session file whose header records the lead session as `parentSession`, so `/resume` nests teammates under the lead like forks. A detached hub daemon (`extensions/teammates/daemon.ts`) owns the listening socket (unix `$TMPDIR/pi-teammates-*/hub.sock`, falling back to TCP on 127.0.0.1), with its address/token persisted under `~/.pi/agent/teammates/<session-hash>.json`. The lead connects to the daemon as a client, teammates connect back with the token, and all exchange newline-delimited JSON frames. On a main-session reload the daemon and teammates stay alive and the new lead extension reconnects from the state file; on quit/session switch the lead asks the daemon to stop every teammate and exit. `send_message` works in both directions (`to: "lead"` from a teammate, teammate-to-teammate routed via the hub); incoming messages are injected as `teammate-message` custom messages that trigger a turn. `stop_teammate` (lead only) asks a teammate to exit, waits up to 5s for it to disconnect, then closes its pane if still open; lead shutdown does the same for every teammate. `list_teammates` (any session) returns every teammate with whether it is connected/working and its context usage in tokens/max tokens; the hub queries each connected teammate over the socket on demand (teammates answer from their `agent_start`/`agent_settled` state and live `getContextUsage()`, with a short timeout falling back to unknown). `/teammates` lists them
- `extensions/shared/` — Reusable utilities:
  - `tui-components` — Reusable TUI components (`PermissionSelector`, `InlineInput`, `NoInputInline`)
  - `config-helpers` — Path helpers for claude config file locations
  - `jsonc-utils` — Strips JSONC comments
  - `pattern-matching` — Glob-style pattern matching with domain filtering support
  - `web-content-cache` — Caches fetched web content
  - `pi-invocation` — `getPiInvocation()` builds the command to start another pi process (used by subagent and teammates)
  - `utils/` — General shared utilities
  - `test/` — Shared test utilities

## Development

- Package manager and runtime: Bun (`bun` is also a dependency for Bun APIs)
- Language: TypeScript 6 with strict mode, verbatim module syntax, ESM (`"type": "module"`)
- Run tests: `bun test`
- Lint: `npx eslint --fix`
- Type check: `npx tsc --noEmit`
- Tests use `bun:test` (`import { describe, test, expect, beforeAll } from "bun:test"`)
- Tests use `beforeAll` for async initialization (e.g., tree-sitter parser)
- No explicit npm scripts in package.json — use the commands above directly

## Code Conventions

- Extension entry points export a default function that receives `ExtensionAPI`
- Register tools via `pi.registerTool()` with TypeBox schemas for parameters
- Hook into events via `pi.on("event_name", handler)` (e.g., `session_start`, `tool_call`)
- Tools provide `renderCall` and `renderResult` functions for custom TUI rendering
- Custom UI via `ctx.ui.custom()` for interactive components
- Tree-sitter parser must be initialized before use — call `await initParser()` in `beforeAll` for tests
- Use `import type` for type-only imports
- 4-space indent, double quotes, semicolons, JSX enabled
- Imports must be sorted (`simple-import-sort` plugin enforces this)
- `noUncheckedIndexedAccess` is enabled — access potentially-undefined array/map indices with care

## Tool Permissions

- `find`, `ls` and `powershell` map to the `bash` permission category; `edit` and `write` map to `edit`. PowerShell commands are parsed with tree-sitter and matched against the same `Bash(...)` rules, case-insensitively
- Subagents start with the `--permission-proxy` flag (registered by tool-permissions) and make no decisions themselves: each tool call is sent to the main process over an RPC `input` request (`pi:permission-request:v1`), decided with the main session's mode, allowlist and prompts, with the classifier seeing only the child's transcript. The subagent definition's tools/disallowedTools are merged last; precedence within merges is deny > ask > allow
- Project-local subagents require user confirmation when the project isn't trusted
