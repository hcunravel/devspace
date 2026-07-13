# Provider execution policy fails closed

Every delegated local agent run carries an explicit read-only, workspace-write,
or full-access execution policy. A Provider Adapter must enforce that policy or
reject the run before starting; prompt-only restrictions and silent widening
are not accepted because DevSpace is remote access to the local machine.
