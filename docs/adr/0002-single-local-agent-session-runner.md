# One runner owns local agent session lifecycle

CLI and MCP scheduling remain separate Adapters, but one LocalAgentSessionRunner
owns target resolution, policy preflight, profile application, CAS state
transitions, provider execution, result persistence, and interrupted-run
recovery. This keeps scheduler mechanics variable without duplicating session
invariants.
