/** What Prem did with the `linkCode` a challenge request carried. */
export enum PhoneLinkCodeOutcome {
  /** The code linked the phone: just now, or on an earlier delivery. */
  Linked = 'linked',
  /**
   * The code is valid and nothing was written. The caller checks that
   * `owner` may text, then asks again naming `owner` to link the phone.
   */
  Pending = 'pending',
  /** Wrong, expired, replaced or spent; the attempt spent phone budget. */
  Rejected = 'rejected',
  /** The phone is linked to another account and the code is someone's live code. */
  Conflict = 'conflict',
  /** The phone has spent its attempt budget; nothing is answered. */
  RateLimited = 'rate_limited',
  /** Not a code: the text is handled as if it carried none. */
  Ignored = 'ignored',
}
