# Zero-ceremony workflow entry

Users interact with DevSpace by describing a result in natural language. They
do not select Product Lines, Tasks, Work Sessions, agents, or Skills during
normal work.

The Workflow Control Plane exposes `prepare_work` as the single preparation
seam for non-trivial design and implementation. It uses semantic intent,
unfinished state, Workspace binding, and Checkpoints to resume one credible
Task automatically. Workspace binding may strengthen a semantic match but must
not attach unrelated work to an existing Task.

Discussion creates no Task. Design may persist a queued draft without a Writer
lease. Explicit implementation creates or resumes a Task and acquires its
Writer lease. The control plane asks for confirmation only when matching is
ambiguous, a new Product Line is proposed, a durable route changes, or the
requested authority or side effect is high risk.

Product state remains in SQLite. Markdown remains for architecture decisions,
human review, Git review, and acceptance evidence. Checkpoint and handoff are
automatic, and recovery returns a compact card rather than exposing internal
identifiers.

Skills and agent routing are internal capabilities. Read-only agents may be
selected automatically. Workspace-writing agents require an authorized Task
Writer; full access, broad scope, unusual quota use, parallel worktrees, and
external effects require confirmation.

This decision refines ADR-0005: Product Lines still own cross-conversation
workflow, but users operate that workflow through natural-language intent
rather than manual lifecycle tools.
