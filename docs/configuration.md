# Configuration Reference

DevSpace can be configured through `devspace init`, persisted config files, or
environment variables.

The default files are:

```text
~/.devspace/config.json
~/.devspace/auth.json
```

Use another config directory with:

```bash
DEVSPACE_CONFIG_DIR=/path/to/config npx @waishnav/devspace serve
```

## Commands

```bash
npx @waishnav/devspace init
npx @waishnav/devspace serve
npx @waishnav/devspace doctor
npx @waishnav/devspace config get
npx @waishnav/devspace config show
npx @waishnav/devspace config set host 127.0.0.1
npx @waishnav/devspace config set port 7676
npx @waishnav/devspace config set domain devspace.example.com
npx @waishnav/devspace config set publicBaseUrl https://devspace.example.com
npx @waishnav/devspace config set widgets changes
npx @waishnav/devspace config rotate-owner
```

`config show` prints effective connection paths and limits without exposing the
Owner password. `config rotate-owner` generates a new password, revokes all
persisted OAuth clients and tokens, and requires a server restart plus MCP
client reconnection. It refuses to run when `DEVSPACE_OAUTH_OWNER_TOKEN` is
supplied by the environment.

## Core Environment Variables

| Variable | Purpose |
| --- | --- |
| `HOST` | Local bind host. Defaults to `127.0.0.1`. |
| `PORT` | Local port. Defaults to `7676`. |
| `DEVSPACE_ALLOWED_ROOTS` | Comma-separated local roots that workspaces may open. |
| `DEVSPACE_PUBLIC_BASE_URL` | Public origin for the server, without `/mcp`. |
| `DEVSPACE_ALLOWED_HOSTS` | Optional Host header allowlist override. |
| `DEVSPACE_OAUTH_OWNER_TOKEN` | Owner password for OAuth approval. Must be at least 16 characters. |
| `DEVSPACE_WORKTREE_ROOT` | Directory for managed Git worktrees. Defaults to `~/.devspace/worktrees`. |
| `DEVSPACE_STATE_DIR` | Directory for SQLite state. Defaults to `~/.local/share/devspace`. |
| `DEVSPACE_INLINE_OUTPUT_CHARACTERS` | Maximum characters returned inline for text-heavy tool output. Defaults to `12000`; larger results use a bounded head/tail preview. |
| `DEVSPACE_CLIENT_ACCESS_MODE` | `off` by default. Set to `enforce` to apply the cooperative client denylist during MCP initialization. |
| `DEVSPACE_DENIED_CLIENTS` | Comma-separated client identities to deny when enforcement is enabled, for example `codex`. Clients that omit `clientInfo` remain allowed. |
| `DEVSPACE_WORKFLOW_TOOLS` | `compact` by default; use `advanced` for low-level workflow lifecycle tools. |
| `DEVSPACE_MCP_SESSION_IDLE_TIMEOUT_MS` | Idle MCP transport lifetime. Defaults to `86400000` (24 hours). |
| `DEVSPACE_MCP_SESSION_CLEANUP_INTERVAL_MS` | MCP cleanup cadence. Defaults to `300000` (5 minutes). |
| `DEVSPACE_MCP_SESSION_HANDSHAKE_TIMEOUT_MS` | Maximum time an initialization reservation or new transport may wait for `notifications/initialized`. Defaults to `30000`. |
| `DEVSPACE_MCP_SESSION_MAX` | Hard cap for active MCP transports. Defaults to `128`. |
| `DEVSPACE_AGENT_RETENTION_DAYS` | Terminal local-agent record retention. Defaults to `30`. |
| `DEVSPACE_AGENT_MAX_RECORDS` | Maximum retained terminal local-agent records. Defaults to `500`. |
| `DEVSPACE_WORKFLOW_AGENT_CALL_MAX` | Maximum managed local-agent calls in one Workflow Run. Defaults to `8`; maximum `256`. |
| `DEVSPACE_AGENT_RESULT_MAX_BYTES` | Maximum UTF-8 bytes persisted from one local-agent result. Defaults to `1048576`; maximum `16777216`. |

The last two settings may also be persisted as `workflowAgentCallMax` and
`localAgentResultMaxBytes`. Calls over the Run limit fail before provider
execution. Oversized results fail closed and are not written to
`local_agent_sessions`.

The managed worktree root is a reserved namespace. After a service restart, an
existing managed worktree may be reopened by its exact persisted path and keeps
the same Workspace ID. An unregistered sibling path under that root is rejected
instead of being treated as an ordinary checkout.

## Native Artifact Download

Native-file download is disabled by default. Enable it when ChatGPT needs to hand
an attached or generated file into an already-open workspace:

```bash
DEVSPACE_ARTIFACTS=1 npx @waishnav/devspace serve
```

This feature supports Linux, macOS, and Windows. Linux uses procfs-backed
directory descriptors, macOS uses descriptor-relative filesystem operations,
and Windows pins each destination directory with a non-delete-sharing handle
while rejecting junctions and other reparse points. The tool is not registered
on the remaining BSD platforms.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DEVSPACE_ARTIFACTS` | `0` | Expose `download_artifact` for trusted native files. |
| `DEVSPACE_ARTIFACT_MAX_FILE_BYTES` | `104857600` | Maximum streamed size of one file (100 MiB). |

The same settings may be persisted in `~/.devspace/config.json` as
`artifactsEnabled` and `artifactMaxFileBytes`.

`download_artifact` accepts the native file object supplied by the MCP connector,
a `workspaceId` returned by `open_workspace`, and a relative workspace `path`.
For ChatGPT hosts that provide an `openai/session` identifier, repeated checkout
opens for the same canonical project in one conversation reuse the persisted
`workspaceId`. DevSpace still prepares and routes the current request on every
open, but omits repeated bootstrap instructions, skills, and agent profiles.
Worktree opens always remain isolated and fresh.
DevSpace safely creates missing parent directories, refuses to overwrite an
existing destination, and returns only the normalized workspace-relative path.
Windows alternate data streams, device names, ambiguous trailing dots or spaces,
and other reserved path segments are rejected.
It does not accept conflict modes, expected hashes, arbitrary URL strings, local
paths, embedded credentials, or extra object fields.

There is no artifact root, total quota, TTL, pinning, persistent database record,
or background artifact cleanup service. See [Native File Download](artifact-exchange.md)
for the supported connector shape and security boundaries.

## OAuth

DevSpace uses a single-user OAuth approval flow.

| Variable | Default |
| --- | --- |
| `DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `3600` |
| `DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS` | `2592000` |
| `DEVSPACE_OAUTH_SCOPES` | `devspace` |
| `DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS` | `chatgpt.com,localhost,127.0.0.1` |

MCP clients discover metadata from:

```text
/.well-known/oauth-protected-resource/mcp
/.well-known/oauth-authorization-server
```

To invalidate every existing connection and issue a new Owner password:

```bash
npx @waishnav/devspace config rotate-owner
npx @waishnav/devspace serve
```

Then reconnect the MCP App and approve it with the newly printed password.

## Tool Modes

`DEVSPACE_TOOL_MODE` controls the tool surface.

| Value | Behavior |
| --- | --- |
| `minimal` | Default. Exposes `open_workspace`, `read`, `write`, `edit`, and `bash`. Clients use `bash` with tools such as `rg`, `find`, and `ls` for inspection. |
| `full` | Exposes the minimal tools plus dedicated `grep`, `glob`, and `ls` tools. |
| `codex` | Experimental. Exposes `open_workspace`, `read`, `apply_patch`, `exec_command`, and `write_stdin`. Existing mutation and shell tools are hidden. |

`DEVSPACE_MINIMAL_TOOLS` remains a backward-compatible alias when
`DEVSPACE_TOOL_MODE` is unset: `1` selects `minimal` and `0` selects `full`.
The `codex` mode must be selected through `DEVSPACE_TOOL_MODE` and always uses
its fixed short tool names regardless of `DEVSPACE_TOOL_NAMING`.

`DEVSPACE_WORKFLOW_TOOLS=compact` hides low-level Product Line, Goal,
Milestone, Task, Work Session, checkpoint, and handoff controls from the model
while keeping them durable in SQLite. Use `advanced` for troubleshooting.

Codex-mode commands run without a PTY by default. Set `tty: true` on
`exec_command` for interactive terminal programs. PTY support uses the optional
`node-pty` dependency; `write_stdin` can send input, poll output, and resize PTY
sessions.

## Widgets

`DEVSPACE_WIDGETS` controls ChatGPT Apps iframe usage.

| Value | Behavior |
| --- | --- |
| `full` | Widget UI is attached to exposed workspace, file, edit, and shell tools. |
| `changes` | Default. Enables the aggregate `show_changes` tool and attaches widget UI to `open_workspace` and `show_changes`. |
| `off` | Disables widget UI. |

The selected mode is persisted in `~/.devspace/config.json`; `DEVSPACE_WIDGETS`
overrides it for one process.

## Skills

| Variable | Purpose |
| --- | --- |
| `DEVSPACE_SKILLS` | Set to `0` to hide skills. Enabled by default. |
| `DEVSPACE_AGENT_DIR` | Defaults to `~/.codex`; its `skills` child is loaded for compatibility. |
| `DEVSPACE_SKILL_PATHS` | Optional comma-separated additional skill directories. |

DevSpace discovers standard Agent Skills from:

- `~/.agents/skills`
- project `.agents/skills`

It also keeps compatibility with:

- `DEVSPACE_AGENT_DIR/skills`, defaulting to `~/.codex/skills`
- additional paths from `DEVSPACE_SKILL_PATHS`

Legacy project paths such as `.pi/skills` can be added through `DEVSPACE_SKILL_PATHS` when needed.

Example:

```bash
DEVSPACE_SKILL_PATHS="$HOME/.claude/skills,$HOME/company/skills" \
npx @waishnav/devspace serve
```

## Logging

| Variable | Default |
| --- | --- |
| `DEVSPACE_LOG_LEVEL` | `info` |
| `DEVSPACE_LOG_FORMAT` | `json` |
| `DEVSPACE_LOG_REQUESTS` | `1` |
| `DEVSPACE_LOG_ASSETS` | `0` |
| `DEVSPACE_LOG_TOOL_CALLS` | `1` |
| `DEVSPACE_LOG_SHELL_COMMANDS` | `0` |
| `DEVSPACE_TRUST_PROXY` | `0` |

Set `DEVSPACE_LOG_FORMAT=pretty` for local debugging.

Set `DEVSPACE_LOG_SHELL_COMMANDS=1` only when you intentionally want command
previews in logs.

## Env-Only Example

```bash
DEVSPACE_OAUTH_OWNER_TOKEN="$(openssl rand -base64 32)" \
DEVSPACE_ALLOWED_ROOTS="$HOME/personal,$HOME/work" \
DEVSPACE_PUBLIC_BASE_URL="https://devspace.example.com" \
DEVSPACE_WORKTREE_ROOT="$HOME/.devspace/worktrees" \
DEVSPACE_ARTIFACTS="1" \
DEVSPACE_TOOL_MODE="minimal" \
DEVSPACE_WIDGETS="full" \
npx @waishnav/devspace serve
```

The environment assignments must be part of the same command invocation, or
exported first.
