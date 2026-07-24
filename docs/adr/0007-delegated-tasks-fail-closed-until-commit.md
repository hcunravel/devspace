# Delegated Tasks fail closed until commit

Implementation Work Sessions persist an implementation route. The default is
`delegated`; `direct` is selected only for an explicitly requested small direct
edit. Direct workspace writes are rejected while a delegated Writer is active,
including after a Worker startup or quota failure. Retrying delegation or
explicitly preparing a direct session are the only recovery routes.

Codex quota preflights are cached for two minutes by Workspace, task content,
model, and thinking level. A matching Worker start reuses that assessment. A
different task or routing choice must obtain a fresh assessment.

Independent acceptance records a Checkpoint but keeps the Task active. A PASS
does not imply that the user approved a commit. `commit_accepted_task` completes
the Task and closes its Writer only after the Git commit succeeds.

Tasks predating durable routing provenance are marked `legacy`. A legacy Task
whose title matches a request but whose Product Line, Goal, Milestone, and Plan
do not match cannot silently win routing. DevSpace proposes a new direction or
asks for confirmation instead.
