# ChatGPT Coding Workflow

DevSpace brings a Codex-style coding-agent loop to ChatGPT and other MCP hosts:
inspect the repo, follow local instructions, make scoped edits, run
verification, and show the user what changed.

## Unified DevSpace Lab Entry Point

`devspace-lab` is the primary user-facing workspace. The user describes the
result in ordinary language; DevSpace keeps Goal, Plan, Task, Work Session,
Checkpoint, agent routing, and Skill details behind that interaction.

Pass the current natural-language request and intent to `open_workspace`. It
opens the directory and runs workflow preparation as one operation, matching
unfinished work before the model inspects old Goals or broad project history.
Call `prepare_work` separately only when the request changes inside an already
open workspace. Preparation returns one of four useful outcomes:

- resume the unique matching Task automatically
- persist a design draft without acquiring a Writer lease
- ask the user to choose between genuinely ambiguous matches
- propose a new Product Line and wait for confirmation before creating it

Discussion does not need a Task. Explicit implementation acquires the Task's
Writer lease and recommends `run_subagent_task` as the default next action. Ask
before a long-term route change, high-risk action, parallel
worktree, broad authority, unusual quota use, or external side effect. Internal
identifiers are diagnostic data, not normal user inputs or outputs.

An implementation Writer records either a `delegated` or `direct` route.
Delegated is the default. Direct edit/write tools fail closed for a delegated
Writer even when its Codex Worker fails; changing to direct requires an explicit
new preparation decision. A successful quota preflight is reused briefly by the
matching Worker start so a second transient quota read cannot change the route.

Read-only inspection agents may run automatically when useful. A writing agent
must be bound to an authorized Task holding the Workspace Writer lease.
Delegation remains inspectable through the selected Profile, Provider, policy,
and Local agent session.

Before a Codex worker starts, DevSpace Lab reads the available live Codex quota
through the local Codex app-server. `check_codex_quota` combines the five-hour
and/or weekly window with the selected task, model, and thinking level and returns:

- `READY`: enough conservative headroom
- `CAUTION`: enough hard reserve, but less than a 10% safety margin
- `BLOCKED`: the task reserve exceeds a live quota window
- `UNAVAILABLE`: live quota could not be verified

`run_subagent_task` automatically performs the same preflight. It starts only
on `READY` unless the user explicitly approves `allowQuotaRisk=true`. The task
reserve is intentionally conservative and is not presented as an exact token
or quota-cost prediction.

By default, implementation continues into an independent read-only
`codex-qa-tester` pass. Failed acceptance may trigger one bounded repair and
one re-check. DevSpace then writes a PASS/FAIL report, closes or hands off the
Task Writer, and prepares a no-write commit preview. It never commits without
explicit user approval.

The older Play a God connector is retired after DevSpace Lab passes local and
public health checks. It is not required for the unified workflow.

## Task Contract

For non-trivial Codex work, describe the result before prescribing the steps.
A generated Codex Task should make these parts explicit:

- `User-visible Result`: what the user should be able to see or do when the task is complete
- `Deliverables`: the files, behavior, or review artifact that must be produced
- `Context`: only the sources that can change the result and why they matter
- `Scope` and `Forbidden`: the few boundaries that prevent real damage or rework
- `Acceptance Criteria`: observable conditions that define completion
- `Verification`: focused commands, replay, or artifact inspection that provides evidence
- `Final Check`: a last comparison of the result, evidence, boundaries, and remaining unknowns

Use only the fields that help for small tasks. Do not turn the contract into a
prompt-filling ritual. When a task references a source workflow report, the
executor must read that complete report; the excerpt embedded in the task is
only a preview.

After the first result, prefer a focused follow-up in the same subagent session
when the user wants a specific correction. Re-state the requested change, keep
the accepted parts unchanged, re-run the affected verification, and perform
acceptance only after the revised result is complete. Start a new session when
the goal or scope materially changes.

Use `resume_subagent` for that focused continuation and `cancel_subagent` when
an active run should stop. Resume keeps the provider session and defaults to the
same model, thinking level, and execution policy. Codex and Claude runs may also
receive an optional JSON Schema; `show_subagent` returns the resulting
`structuredOutput` alongside the durable text response.

## Delegated execution policy

Every subagent profile declares `access: read_only`, `workspace_write`, or
`full_access`. DevSpace enforces that policy through the selected provider
Adapter and rejects unsupported combinations before starting the provider. Raw
provider runs default to `read_only`; access is never widened silently.

CLI and MCP use the same durable local-agent session lifecycle. Runs are guarded
by a unique run id so a late worker cannot overwrite a newer result. MCP
in-process runs are reconciled across server restarts, detached CLI workers are
checked by PID and command identity, and unclaimed starting runs fail after the
dispatch grace period.

## Durable product workflow

Long-lived workflow identity belongs to a Product Line, not a Workspace or a
ChatGPT conversation. Each Product Line retains Goal history, permits one active
Goal and one active Milestone, and gives that Milestone one shared Plan. The Plan
is split into independently resumable Tasks.

For implementation, DevSpace starts a Work Session for one Task and Workspace.
A Task permits one active Writer Work Session; other conversations may inspect
it in read-only mode. Checkpoints and handoff are automatic. A later
conversation sends its natural-language request through `prepare_work`; a
unique match resumes with a compact recovery card built from the latest
Checkpoint and current Git facts. MCP transport session IDs are diagnostic only
and are never durable workflow identity.

All workflow writes use transactional SQLite compare-and-swap updates. Writer
leases last 30 minutes and renew on authorized writes. Existing workspace Goal
and Plan rows are imported once into a `Legacy: <workspace>` Product Line and
remain untouched as rollback evidence.

Independent acceptance checkpoints a passing Task but does not complete it.
The Task becomes completed and the Writer lease is released only after the
accepted Git commit succeeds. Failed acceptance hands the Writer off with its
blockers.

## Authoritative catalogs

The Tool catalog is the source of truth for registered names, categories,
enablement, and advertised capabilities. MCP tests compare `listTools()` with
the catalog. Skill search, slash aliases, source precedence, instructions, and
activation are likewise resolved through one Skill activation Module.

## Open One Workspace

ChatGPT should call `open_workspace` once for a project folder:

```json
{
  "path": "~/work/my-project"
}
```

The result includes a `workspaceId`. All later file, search, edit, show-changes,
and shell calls should reuse that same `workspaceId`.

Do not reopen the same folder unless:

- the `workspaceId` is rejected as unknown
- the user switches to another folder
- the user switches between checkout and worktree mode
- the user explicitly asks to reopen

## Checkout Mode

Checkout mode is the default. DevSpace opens the actual directory:

```json
{
  "path": "~/work/my-project"
}
```

Use this when the user wants ChatGPT to work in the current checkout.

## Worktree Mode

Use worktree mode for isolated parallel work:

```json
{
  "path": "~/work/my-project",
  "mode": "worktree"
}
```

Managed worktrees are created under:

```text
~/.devspace/worktrees
```

Worktree mode requires a Git repository with at least one commit. It starts from
`HEAD` unless `baseRef` is provided.

Uncommitted source checkout changes are not copied into the managed worktree.
DevSpace reports when the source checkout was dirty so the model can decide how
to proceed with the user.

## Project Instructions

When a workspace opens, DevSpace loads root-level instruction files:

- `AGENTS.md`
- `AGENTS.MD`
- `CLAUDE.md`
- `CLAUDE.MD`

Nested instruction files are returned as `availableAgentsFiles`. The model
should read the relevant nested file before working under that directory.

This keeps instructions explicit and inspectable instead of silently injecting
new context during later tool calls.

## Skills

Skills are available as internal coding-agent capabilities.

DevSpace discovers standard Agent Skills from:

- `~/.agents/skills`
- project `.agents/skills`

It also keeps compatibility with:

- `DEVSPACE_AGENT_DIR/skills`, defaulting to `~/.codex/skills`
- additional paths from `DEVSPACE_SKILL_PATHS`

Legacy project paths such as `.pi/skills` can be added through `DEVSPACE_SKILL_PATHS` when needed.

The model should activate a Skill only when the user explicitly names it or its
process materially affects safety or quality. Skill discovery and names stay
out of the normal user-facing workflow.

Skill paths may be outside the workspace. DevSpace only permits reading:

- advertised `SKILL.md` files
- files under a skill directory after that skill's `SKILL.md` has been read

Set `DEVSPACE_SKILLS=0` to hide skills from workspace output.

## Tool Names

DevSpace exposes these tool names:

- `open_workspace`
- `read`
- `write`
- `edit`
- `bash`

The default compact workflow surface additionally exposes:

- `prepare_work`
- `get_plan`, `get_goal`
- `write_workflow_report`, `create_codex_task`, `create_acceptance_report`
- `check_codex_quota`, `run_subagent_task`, `show_subagent`
- `resume_subagent`, `cancel_subagent`
- `commit_accepted_task`

Set `DEVSPACE_WORKFLOW_TOOLS=advanced` only for lifecycle troubleshooting. It
restores Product Line, Goal, Milestone, Task, Work Session, checkpoint,
handoff, and catalog inspection tools.

By default, DevSpace also runs in `DEVSPACE_TOOL_MODE=minimal`, so dedicated
`grep`, `glob`, and `ls` tools are hidden. Use `bash` with command-line tools
such as `rg`, `find`, and `ls` for search and directory inspection.

Use `DEVSPACE_TOOL_MODE=full` to restore dedicated search and directory tools.

The experimental Codex-style surface is enabled with
`DEVSPACE_TOOL_MODE=codex`. It exposes:

- `open_workspace`
- `read`
- `apply_patch`
- `exec_command`
- `write_stdin`

In this mode, `write`, `edit`, `bash`, `grep`, `glob`, and `ls` are not
registered. `exec_command` returns a process session ID when a command is still
running after its yield window. Use `write_stdin` to poll it, send input, resize
a PTY, or send Ctrl-C. Set `tty: true` only for commands that need a terminal.

## Show Changes

By default, `DEVSPACE_WIDGETS=full`.

In that mode, DevSpace attaches widget UI to the exposed workspace, file, edit,
and shell tools. The aggregate `show_changes` tool is not exposed by default.

Use `DEVSPACE_WIDGETS=off` to disable widget UI, or `DEVSPACE_WIDGETS=changes`
to expose the aggregate show-changes flow.

## Shell Use

The shell tool is for commands that belong in a terminal:

- tests
- builds
- git inspection
- package scripts
- environment checks

File writes should go through the edit/write tools rather than shell
redirection, heredocs, `tee`, `sed -i`, or generated scripts.

## Accepted Commit

Acceptance and Git commit are separate gates. A PASS report should record the
exact workspace-relative `acceptedFiles` it covers.

Call `commit_accepted_task` first with `confirm=false`. The preview verifies:

- the acceptance verdict is PASS
- every requested file is named by the acceptance report
- every requested file still has an uncommitted change
- no unrelated file is already staged
- no credential, database, logs, or sessions path is included

After showing that preview, call again with `confirm=true` only when the user
explicitly approves. The tool stages and commits only those accepted files and
never pushes.

## Runtime retention and diagnostics

MCP transports are reclaimed after 10 idle minutes and capped at 128 active
sessions by default. Local terminal agent records are retained for 30 days and
bounded to the newest 500 terminal records. Active runs are never pruned.

`/healthz` reports the build version, MCP session pressure, provider
availability, process memory, active Tasks/Writers, and local-agent counts.
Workflow report filenames include time, milliseconds, and a collision suffix,
so multiple reports for the same topic on one day remain distinct. Task and
acceptance documents keep their source path as lineage.
