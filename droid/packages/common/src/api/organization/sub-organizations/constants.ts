/**
 * Sub-org names are embedded in WorkOS role names like `${name} - Manager`,
 * and WorkOS rejects role names over 48 characters.
 */
export const SUB_ORGANIZATION_NAME_MAX_LENGTH = 38;

/** Separates ancestor names inside an organization's `fullName` path. */
export const SUB_ORGANIZATION_FULL_NAME_DELIMITER = '/';

/**
 * Sub-organizations allowed under one root, excluding the root itself.
 *
 * Subtree-wide writes have to fit in a single atomic Firestore batch, capped at
 * 500 operations: renaming an org rewrites the stored `fullName` of every
 * descendant, and there is no atomic way to split that across batches. Holding
 * trees far below the ceiling keeps headroom for future subtree operations that
 * write more than one document per organization. Raise this on request.
 */
// TODO: Make this a feature flag so the limit can be raised per-org.
export const SUB_ORGANIZATION_MAX_COUNT = 8;

export const SUB_ORGANIZATION_BINDING_CLAIM_VALUE_MAX_BYTES = 512;

export const SUB_ORGANIZATION_PARENT_NOT_ROOT_MESSAGE =
  'Sub-organizations can only be created directly under the root organization.';
