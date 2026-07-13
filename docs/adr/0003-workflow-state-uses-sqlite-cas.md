# Workflow state uses SQLite compare-and-swap

Superseded in ownership scope by ADR-0005. SQLite compare-and-swap remains the
storage rule, while Product Lines now own durable workflow identity.

Goal and Plan state are stored as separate Workspace rows in the existing
SQLite/WAL database and updated transactionally by revision. Legacy JSON is
validated and imported once but retained as rollback evidence; SQLite wins once
durable rows exist.
