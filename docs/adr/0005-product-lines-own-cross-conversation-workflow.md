# Product Lines own cross-conversation workflow

Product Line is the durable product identity. Goal history, the active
Milestone, its shared Plan, and resumable Tasks live behind the Workflow Control
Plane Module. Workspace remains an execution binding and ChatGPT conversations
use DevSpace Work Sessions rather than MCP transport IDs as identity.

A Task permits one active Writer Work Session with a renewable lease. Handoff
and recovery persist a Checkpoint containing current Git facts plus a compact
explanation. This supersedes ADR-0003's Workspace ownership model while keeping
SQLite compare-and-swap and legacy rows as rollback evidence.
