/** Workflows that run only on a Private deployment's Postgres worker. */
export enum PrivateWorkflowKey {
  Qualification = 'qualification-v1',
  SandboxEnvironmentBuild = 'sandbox-environment-build-v1',
  AutomationRun = 'automation-run-v1',
}

export enum WorkflowIntakeKind {
  Start = 'start',
  Resume = 'resume',
}

export enum WorkflowIntakeStatus {
  Pending = 'pending',
  Leased = 'leased',
  Delivered = 'delivered',
  Incompatible = 'incompatible',
  Failed = 'failed',
  Superseded = 'superseded',
}
