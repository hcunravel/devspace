# ADR 0008: Conversation-scoped checkout reuse

## Status

Accepted

## Context

Some MCP hosts call `open_workspace` repeatedly in one conversation. Creating a
new checkout Workspace each time duplicates bootstrap instructions and leaves
the model with several valid identifiers for the same local project.

DevSpace already has durable Product Line, Task, and Work Session identities.
The host conversation must not become another source of workflow truth.

## Decision

When a host supplies an `openai/session` metadata value, DevSpace persists a
binding from that conversation and canonical checkout target to one Workspace.
Repeated checkout opens reuse that Workspace and omit bootstrap instructions,
skills, agent profiles, and diagnostics from model-visible output.

The current request still passes through workflow preparation and implementation
routing every time. Worktree requests always create isolated Workspaces, while
opening an existing managed worktree path preserves the existing exact-reopen
behavior.

Conversation binding state is hidden from model structured output. The UI card
may retain lifecycle flags for diagnosis. Existing long Workspace identifiers
remain valid; newly created identifiers use a shorter random form.

## Consequences

- Repeated ChatGPT opens use fewer tokens and one stable checkout identifier.
- Service restarts preserve the binding through SQLite.
- Hosts without conversation metadata keep the prior behavior.
- Conversation identity remains transport metadata, not Task or Work Session identity.
