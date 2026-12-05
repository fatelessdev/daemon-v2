/** Public `code` on refused profile Slack app requests, for clients to branch on. */
export enum SlackProfileAppErrorCode {
  /** `slack_profile_apps` is off for the organization. */
  Disabled = 'slack_profile_apps_disabled',
  /** Built-in profiles have no app; Org Default is the organization's app. */
  BuiltInProfile = 'slack_profile_app_builtin_profile',
  SlackNotConnected = 'slack_not_connected',
  ManagerAccessMissing = 'slack_manager_access_missing',
  LimitReached = 'slack_profile_app_limit',
  /** The request named an app the profile no longer holds. */
  Replaced = 'slack_profile_app_replaced',
  /** The action is not one the app's current state accepts. */
  WrongState = 'slack_profile_app_wrong_state',
  /**
   * The organization encrypts its data with its own key, and profile apps
   * keep their Slack credentials under Factory's key.
   */
  CmekUnsupported = 'slack_profile_app_cmek_unsupported',
}

/** One step of a profile Slack app's lifecycle. */
export enum SlackProfileAppStep {
  /** Slack creates the app from its manifest. */
  ManifestCreate = 'manifest_create',
  /**
   * Event delivery is turned on. The app is created without it, so Slack's
   * URL check reaches Factory only once the app's signing secret is stored.
   */
  EventsEnable = 'events_enable',
  /** The Factory icon is set on the app. */
  IconSet = 'icon_set',
  /** Who may talk to the app is set. Enterprise Grid only; skipped elsewhere. */
  PermissionsSet = 'permissions_set',
  /** The app is installed in the workspace. */
  Install = 'install',
  /** The installed bot user is confirmed. */
  AuthTest = 'auth_test',
  /** The app's name and handle are updated (rename). */
  ManifestUpdate = 'manifest_update',
  /** The app is deleted in Slack. */
  ManifestDelete = 'manifest_delete',
}

/** Why the organization cannot create a profile Slack app right now. */
export enum SlackProfileAppsBlockedReason {
  /** The organization's Slack app is not connected. */
  SlackNotConnected = 'slack_not_connected',
  /**
   * Managing profile apps needs manager access the organization does not
   * have. Existing profile apps keep working.
   */
  ManagerAccessMissing = 'manager_access_missing',
  /** The organization already holds the maximum number of profile apps. */
  LimitReached = 'limit_reached',
  /**
   * The organization, or its root, encrypts with its own key; profile apps
   * keep their Slack credentials under Factory's key.
   */
  CmekUnsupported = 'cmek_unsupported',
}

/** A write the server accepts for a profile's Slack app. */
export enum SlackProfileAppAction {
  Create = 'create',
  Retry = 'retry',
  /** Re-asks Slack about a pending install, or reinstalls a removed app. */
  Refresh = 'refresh',
  Rename = 'rename',
  Delete = 'delete',
}

/**
 * Why an install waits for, or was refused by, a Slack admin, from Slack's
 * answer to the install.
 */
export enum SlackProfileAppApprovalStatus {
  /** Admin approval is needed and can be requested at the link. */
  Requestable = 'requestable',
  /** An approval request is waiting for a Slack admin. */
  Requested = 'requested',
  /** A Slack admin must allow the install; there is no request to act on. */
  Required = 'required',
  /** A Slack admin denied the app. */
  Denied = 'denied',
  /** Slack cannot install the app for Factory; a person installs it at the link. */
  ManualInstall = 'manual_install',
}
