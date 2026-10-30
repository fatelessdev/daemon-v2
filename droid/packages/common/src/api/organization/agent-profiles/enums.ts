/**
 * How machines are provisioned for an agent profile's sessions.
 * Absent on a config until an admin picks one.
 */
export enum AgentProfileMachineType {
  /** Factory provisions a machine per worker session. */
  Dynamic = 'dynamic',
  /** Sessions are allocated onto the admin-managed computer pool. */
  Persistent = 'persistent',
}
