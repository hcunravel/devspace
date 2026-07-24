# Delegated Tasks fail closed until commit

Implementation Work Sessions persist an implementation route. The default is
`delegated`; `direct` is selected only for an explicitly requested small direct
edit. A natural-language request that assigns the complete task to DevSpace
selects `adaptive`: DevSpace first judges whether its direct workspace tools can
complete and verify the bounded task, while the same Writer permits Codex as a
fallback when they cannot. Direct workspace writes remain rejected for a
strictly delegated Writer, and delegated writes are rejected for a strictly
direct Writer.

Codex quota preflights are cached for two minutes by Workspace, task content,
model, and thinking level. A matching Worker start reuses that assessment. A
different task or routing choice must obtain a fresh assessment.

Independent acceptance records a Checkpoint but keeps the Task active.
`commit_accepted_task` completes the Task and closes its Writer only after the
Git commit succeeds. The optional `autoCommitAccepted` policy is standing user
authorization to commit after PASS; it does not bypass accepted-file,
protected-path, staged-file, or repository-root checks, and it never pushes.

Tasks predating durable routing provenance are marked `legacy`. A legacy Task
whose title matches a request but whose Product Line, Goal, Milestone, and Plan
do not match cannot silently win routing. DevSpace proposes a new direction or
asks for confirmation instead.
