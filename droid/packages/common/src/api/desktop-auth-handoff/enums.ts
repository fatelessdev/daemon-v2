/** Lifecycle of a desktop sign-in relay record. `Expired` is never stored; the backend derives it from `expiresAt`. */
export enum DesktopAuthRelayStatus {
  Pending = 'pending',
  Received = 'received',
  Ready = 'ready',
  Consumed = 'consumed',
  CodeReady = 'code_ready',
  Delivered = 'delivered',
  Declined = 'declined',
  Expired = 'expired',
}

/** What the desktop reported when it received the relay link. */
export enum DesktopAuthRelayDesktopState {
  SignedOut = 'signed_out',
  SignedInSameUser = 'signed_in_same_user',
  SignedInOtherUser = 'signed_in_other_user',
}

/** The rule a desktop sign-in authorize URL failed; never the URL itself. */
export enum DesktopAuthorizeUrlRejection {
  TooLong = 'too_long',
  Unparseable = 'unparseable',
  Origin = 'origin',
  Path = 'path',
  Fragment = 'fragment',
  UnknownParam = 'unknown_param',
  DuplicateParam = 'duplicate_param',
  MissingParam = 'missing_param',
  ClientId = 'client_id',
  ResponseType = 'response_type',
  Provider = 'provider',
  CodeChallengeMethod = 'code_challenge_method',
  CodeChallenge = 'code_challenge',
  State = 'state',
  ScreenHint = 'screen_hint',
  LoginHint = 'login_hint',
  RedirectUriUnparseable = 'redirect_uri_unparseable',
  RedirectUriUserinfo = 'redirect_uri_userinfo',
  RedirectUriQueryOrFragment = 'redirect_uri_query_or_fragment',
  RedirectUriPath = 'redirect_uri_path',
  RedirectUriOrigin = 'redirect_uri_origin',
}
