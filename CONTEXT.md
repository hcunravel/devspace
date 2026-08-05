# DevSpace

DevSpace exposes approved local development directories to a remote MCP host
while keeping filesystem access, delegated agent execution, and durable work
explicit and inspectable.

## Language

**Workspace**:
An approved local project directory or managed worktree opened once and reused through a stable identifier.
_Avoid_: Project session, repository handle

**MCP host**:
The remote ChatGPT, Claude, or other MCP-capable client that directly operates a **Workspace**.
_Avoid_: Supervisor agent, controller

**Profile**:
A user-owned role definition that selects a **Provider**, model, reasoning level, and **Execution policy**.
_Avoid_: Persona, agent config

**Provider**:
A local coding harness such as Codex, Claude, OpenCode, Pi, Cursor, or Copilot.
_Avoid_: Backend agent, model vendor

**Local agent session**:
A durable record of delegated work, including its **Profile**, **Provider**, lifecycle state, and latest result.
_Avoid_: Worker process, subagent run

**Execution policy**:
The enforced filesystem authority granted to a **Local agent session**: read-only, workspace-write, or full-access.
_Avoid_: Prompt rule, permission hint

**Product Line**:
A durable product-development track with its own Goal history and one active Milestone.
_Avoid_: Workspace goal, Telegram topic

**Milestone**:
The current user-visible result pursued inside a **Product Line** and owning one shared Plan.
_Avoid_: Phase label, chat objective

**Task**:
An independently resumable slice of a Milestone Plan that may span multiple ChatGPT conversations.
_Avoid_: Conversation, prompt

**Work Session**:
A DevSpace-owned binding between one **Task** and one **Workspace**, used by a temporary ChatGPT conversation. A Task permits only one active Writer Work Session.
_Avoid_: MCP session, conversation ID, Local agent session

**Checkpoint**:
A durable handoff packet combining deterministic Workspace and Git facts with a compact explanation of completed and remaining work.
_Avoid_: Chat summary, transcript

**Workflow state**:
Durable Product Line, Goal, Milestone, Plan, Task, Work Session, Checkpoint, and event history stored in SQLite.
_Avoid_: Task cache, workflow JSON

**Workflow artifact**:
A human-readable report, Codex task, or acceptance record written under `reports/devspace-workflow/`.
_Avoid_: Generated output, workflow state

**Work request**:
The user's natural-language description of a desired result, interpreted by the Workflow Control Plane without requiring workflow identifiers or a fixed form.
_Avoid_: Task creation form, workflow command

**Recovery card**:
The compact user-relevant state returned when a unique unfinished Task resumes: achieved result, verification, remaining work, decisions, and blockers, without internal identifiers.
_Avoid_: Full checkpoint dump, chat transcript

**Tool catalog**:
The single authoritative inventory that drives tool registration, visibility, classification, and advertised capabilities.
_Avoid_: Tool list, capability constants

**Skill activation**:
The resolution and loading of one system, project, or global skill under the documented precedence and read-authority rules.
_Avoid_: Skill lookup, command routing

## Relationships

- An **MCP host** opens and operates one or more **Workspaces**.
- An MCP-host conversation may reuse one checkout **Workspace** as a transport convenience, but it never owns durable workflow identity.
- A **Work request** is matched to existing product work before new durable state is proposed.
- A **Workspace** exposes execution tools but does not own product identity.
- A **Product Line** owns Goal history and at most one active **Milestone**.
- A **Milestone** owns one shared Plan and multiple **Tasks**.
- A **Task** may be continued by multiple sequential **Work Sessions** across ChatGPT conversations.
- A Writer **Work Session** owns a renewable lease for its **Workspace**; other sessions are read-only until handoff.
- A **Checkpoint** is the recovery seam between two **Work Sessions**.
- A **Recovery card** is the minimal presentation of that recovery state to the MCP host.
- A **Profile** selects exactly one **Provider** and one **Execution policy**.
- A **Local agent session** runs inside one **Workspace** through one **Provider**.
- Every **Provider** must enforce the requested **Execution policy** or reject the run.
- The **Tool catalog** determines what the **MCP host** can discover and call.
- **Skill activation** may grant read authority to resources bundled with the activated skill.

## Example dialogue

> **Developer:** "Can the reviewer inspect this Workspace without changing it?"
> **Domain expert:** "Yes, but only if its Profile requests the read-only Execution policy and the selected Provider can enforce it; otherwise the Local agent session must be rejected."

## Flagged ambiguities

- "Subagent" previously meant both a role definition and a running process. Use **Profile** for the role and **Local agent session** for the durable run.
- "Allowed" previously meant workspace-write for Codex but had undefined semantics for other Providers. Use the explicit **Execution policy** terms.
