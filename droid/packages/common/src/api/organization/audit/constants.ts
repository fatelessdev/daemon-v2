import { AuditEventType } from './enums';

export const AUDIT_LOG_DEFAULT_PAGE_SIZE = 25;
export const AUDIT_LOG_MAX_PAGE_SIZE = 100;
/** The employee support viewer reads full pages unless it asks for fewer. */
export const SUPPORT_AUDIT_LOG_DEFAULT_PAGE_SIZE = 100;
/** Longest event type or source value a support listing filter accepts. */
export const SUPPORT_AUDIT_LOG_FILTER_MAX_LENGTH = 128;

/**
 * `organization` query value that merges the active org with every org below
 * it. Any other value names a single org in the active org's subtree.
 */
export const AUDIT_LOG_ALL_ORGANIZATIONS = 'all';

/**
 * Largest set of orgs the merged view queries. The merge runs one Firestore
 * query per org on every page, so this guards that fan-out; other-region orgs
 * are listed but never queried, so only orgs this deployment serves count
 * against the cap. It is deliberately not tied to the sub-organization
 * creation limit. Revisit once audit reads move to Postgres and the merge
 * becomes a single query.
 */
export const AUDIT_LOG_MAX_MERGED_ORGANIZATIONS = 100;

/**
 * Event types whose payloads record a scope. Filtering by scope matches on
 * `payload.scope`, so it can only ever return these types; pairing it with any
 * other event type describes an empty set.
 */
export const SCOPED_AUDIT_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  AuditEventType.UserLimitChange,
  AuditEventType.IntegrationChange,
]);
