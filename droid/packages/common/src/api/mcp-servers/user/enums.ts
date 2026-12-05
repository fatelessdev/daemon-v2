/** Why a change to a member's user servers (cloud) was refused. */
export enum UserMcpServerErrorCode {
  /** The organization has a server Droid keys alike; organization servers win. */
  NameTakenByOrg = 'name_taken_by_org',
  /** The member already has a user server (cloud) Droid keys alike. */
  NameTaken = 'name_taken',
  LimitReached = 'limit_reached',
  NotFound = 'server_not_found',
  /** The caller's MCP policy does not allow the server's host. */
  HostNotAllowed = 'host_not_allowed',
}

/** What Droid does with one of the member's user servers (cloud). */
export enum UserMcpServerState {
  /** In the member's catalog: Droid delivers it and the member can sign in. */
  Active = 'active',
  /**
   * The organization turned user servers (cloud) off, or the caller's MCP
   * policy does not allow it, so Droid leaves it out.
   */
  BlockedByPolicy = 'blocked_by_policy',
  /** An organization server has a name Droid keys alike, so it wins. */
  HiddenByOrg = 'hidden_by_org',
}

export enum UserMcpServersPath {
  /** `GET` lists and `POST` adds; `PATCH` and `DELETE` take `/:id`. */
  Collection = '/api/mcp/servers/user',
}
