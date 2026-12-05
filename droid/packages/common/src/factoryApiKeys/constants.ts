import { EVAL_RUN_MAX_AGE_MS } from '../api/evaluations/constants';
import { AuditEventType } from '../api/organization/audit/enums';
import { SESSION_METADATA_SESSIONS_PATH } from '../api/v0/reporting/constants';
import { SESSION_METADATA_QUERY_KEYS } from '../api/v0/reporting/schema';
import { OrgKeyRole, OrgKeyRolePermission, FactoryApiKeySource } from './enums';

import type { OrgKeyRoleDefinition } from './types';

export const ORG_KEY_ROLE_READ_AUDIT_EVENT = AuditEventType.OrgKeyRoleRead;
export const ORG_KEY_ROLE_COMMAND_AUDIT_EVENT =
  AuditEventType.OrgKeyRoleCommand;

/** Fixed, credential-free denial text shared by issuers and safe UI error parsing. */
export const API_KEY_DENIAL_MESSAGES = {
  paidSubscriptionRequired:
    'Factory API keys require an active paid subscription',
  userCreatedCredentialRequired:
    'Only access tokens and user-created API keys can create Factory API keys.',
  managerRequired:
    'Your organization administrator has restricted Factory API key creation to owners and managers.',
  unsupportedOrgKeyRole: 'Unsupported org key role.',
  unsupportedOrgKeyRolePermissions:
    'The requested permissions are not supported for this key role.',
  orgKeyRoleUnavailable: 'Org key role is unavailable.',
  complianceExportUnavailable: 'Compliance session export is unavailable.',
};

export const ORG_KEY_ROLE_FIELD_CONTRACTS = {
  [OrgKeyRole.ComplianceExport]: 'complianceSessionsAndMessages',
  [OrgKeyRole.SessionMetadata]: 'sessionMetadata',
};

/** Gate definitions live with their roles; the global flag catalog aliases them. */
export const ORG_KEY_ROLE_FLAGS = {
  ComplianceExport: {
    displayName: 'Compliance Session Export',
    statsigName: 'compliance_session_export',
    defaultValue: false,
  },
  SessionMetadata: {
    displayName: 'Session Metadata API Keys',
    statsigName: 'session_metadata_api_keys',
    defaultValue: false,
  },
  AgentHub: {
    displayName: 'Agent Hub API Keys',
    statsigName: 'agent_hub_api_keys',
    defaultValue: false,
  },
  AgentHubApprove: {
    displayName: 'Agent Hub Approve API Keys',
    statsigName: 'agent_hub_approve_api_keys',
    defaultValue: false,
  },
};

const V0_SESSION_PATH = String.raw`^/api/v0/sessions/[0-9a-f-]{36}`;

/** Organization-wide reads on the existing Sessions API routes. */
const AGENT_HUB_READ_OPERATIONS = [
  {
    methods: ['GET'],
    path: '/api/v0/sessions',
    queryKeys: [
      'limit',
      'cursor',
      'updatedAfter',
      'updatedBefore',
      'sessionIds',
      'excludeSubagents',
    ],
  },
  {
    methods: ['GET'],
    path: new RegExp(`${V0_SESSION_PATH}$`, 'i'),
    queryKeys: [],
  },
  {
    methods: ['GET'],
    path: new RegExp(`${V0_SESSION_PATH}/messages$`, 'i'),
    queryKeys: ['limit', 'cursor', 'role'],
  },
  {
    methods: ['GET'],
    // The ID's length is bounded after decoding, where the read validates it.
    path: new RegExp(`${V0_SESSION_PATH}/messages/[^/]+$`, 'i'),
    queryKeys: [],
  },
  {
    methods: ['GET'],
    path: new RegExp(`${V0_SESSION_PATH}/elicitations$`, 'i'),
    queryKeys: [],
  },
  {
    methods: ['GET'],
    path: '/api/internal/prem/me',
    premOperation: 'agent-hub.read',
  },
];

/**
 * Respond and Approve answer on this one route. Which permission an answer
 * needs (Respond for AskUser, Approve for a permission prompt) is checked
 * against the pending request itself, not the route.
 */
const AGENT_HUB_ELICITATION_ANSWER_OPERATION = {
  methods: ['POST'],
  path: new RegExp(`${V0_SESSION_PATH}/elicitations/[^/]{1,256}$`, 'i'),
  queryKeys: [],
};

const AGENT_HUB_COMMAND_HANDSHAKE_OPERATION = {
  methods: ['GET'],
  path: '/api/internal/prem/me',
  premOperation: 'agent-hub.command',
};

/** Commands into a session, on top of Read. */
const AGENT_HUB_RESPOND_OPERATIONS = [
  {
    methods: ['POST'],
    path: new RegExp(`${V0_SESSION_PATH}/messages$`, 'i'),
    queryKeys: [],
  },
  AGENT_HUB_ELICITATION_ANSWER_OPERATION,
  AGENT_HUB_COMMAND_HANDSHAKE_OPERATION,
];

/** Permission and spec prompt answers only; Approve cannot send messages. */
const AGENT_HUB_APPROVE_OPERATIONS = [
  AGENT_HUB_ELICITATION_ANSWER_OPERATION,
  AGENT_HUB_COMMAND_HANDSHAKE_OPERATION,
];

/** The organization's user list, the one route Users read grants. */
export const AGENT_HUB_USERS_READ_PATH = '/api/v0/organization/users';

/** User list include flags a Users read key is refused, even when `false`. */
export const AGENT_HUB_USERS_READ_REFUSED_QUERY_KEYS = [
  'includeRole',
  'includeStatus',
  'includeGroups',
] as const;

/**
 * The organization's user list, on top of Read. Its include flags are allowed
 * here only so the route can refuse them with a specific 400.
 */
const AGENT_HUB_USERS_READ_OPERATIONS = [
  {
    methods: ['GET'],
    path: AGENT_HUB_USERS_READ_PATH,
    queryKeys: ['limit', 'cursor', ...AGENT_HUB_USERS_READ_REFUSED_QUERY_KEYS],
  },
];

/** One org key role registry; the backend centrally enforces these policies. */
export const ORG_KEY_ROLES: readonly OrgKeyRoleDefinition[] = [
  {
    orgKeyRole: OrgKeyRole.Standard,
    source: FactoryApiKeySource.User,
    labelKey: 'apiKeyRow.standard',
  },
  {
    orgKeyRole: OrgKeyRole.ComplianceExport,
    source: FactoryApiKeySource.ComplianceExport,
    labelKey: 'apiKeyRow.complianceExport',
    descriptionKey: 'createApiKeyFormFields.complianceExportDescription',
    policy: {
      flag: ORG_KEY_ROLE_FLAGS.ComplianceExport,
      operations: [
        { methods: ['GET'], path: '/api/v0/compliance/sessions' },
        {
          methods: ['GET'],
          path: /^\/api\/v0\/compliance\/sessions\/[0-9a-f-]{36}\/messages$/i,
        },
        {
          methods: ['GET'],
          path: '/api/internal/prem/me',
          premOperation: 'compliance.export',
        },
      ],
      tier: 'existing',
      fieldContract: ORG_KEY_ROLE_FIELD_CONTRACTS[OrgKeyRole.ComplianceExport],
      auditEvent: 'compliance_export',
    },
  },
  {
    orgKeyRole: OrgKeyRole.SessionMetadata,
    source: FactoryApiKeySource.SessionMetadata,
    labelKey: 'apiKeyRow.sessionMetadata',
    descriptionKey: 'createApiKeyFormFields.sessionMetadataDescription',
    policy: {
      flag: ORG_KEY_ROLE_FLAGS.SessionMetadata,
      operations: [
        {
          methods: ['GET'],
          path: SESSION_METADATA_SESSIONS_PATH,
          queryKeys: SESSION_METADATA_QUERY_KEYS,
        },
        {
          methods: ['GET'],
          path: '/api/internal/prem/me',
          premOperation: 'session-metadata.read',
        },
      ],
      permissions: {
        [OrgKeyRolePermission.Read]: {
          flag: ORG_KEY_ROLE_FLAGS.AgentHub,
          requires: [],
          operations: AGENT_HUB_READ_OPERATIONS,
        },
        [OrgKeyRolePermission.Respond]: {
          flag: ORG_KEY_ROLE_FLAGS.AgentHub,
          requires: [OrgKeyRolePermission.Read],
          operations: AGENT_HUB_RESPOND_OPERATIONS,
        },
        [OrgKeyRolePermission.Approve]: {
          flag: ORG_KEY_ROLE_FLAGS.AgentHubApprove,
          requires: [OrgKeyRolePermission.Read],
          operations: AGENT_HUB_APPROVE_OPERATIONS,
        },
        [OrgKeyRolePermission.UsersRead]: {
          flag: ORG_KEY_ROLE_FLAGS.AgentHub,
          requires: [OrgKeyRolePermission.Read],
          operations: AGENT_HUB_USERS_READ_OPERATIONS,
          // Its only route is root-only, so a sub-organization key could never use it.
          rootOrgOnly: true,
        },
      },
      tier: 'paid',
      fieldContract: ORG_KEY_ROLE_FIELD_CONTRACTS[OrgKeyRole.SessionMetadata],
      auditEvent: ORG_KEY_ROLE_READ_AUDIT_EVENT,
    },
  },
];

// Constants to avoid magic numbers.
// IMPORTANT: this is currently hardcoded in scrubSecrets.ts due to
// issues with regex and string interpolation.
export const FACTORY_API_KEY_PREFIX = 'fk-';
export const SECRET_BYTES = 32;
export const SALT_BYTES = 16;
export const SCRYPT_KEYLEN = 32;
export const FINGERPRINT_LENGTH = 8; // Displayable suffix length

/**
 * Bounds an admin may choose for the `apiKeyMaxLifetimeDays` managed
 * setting, which caps how far out a new user-created key may expire.
 */
export const API_KEY_MAX_LIFETIME_MIN_DAYS = 1;
export const API_KEY_MAX_LIFETIME_MAX_DAYS = 365;
/** Cap proposed when an admin first turns the lifetime limit on. */
export const API_KEY_MAX_LIFETIME_DEFAULT_DAYS = 90;

/** 30 days in milliseconds — matches E2B sandbox max lifetime. */
export const SESSION_API_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Outlives the eval run, so inference cannot lose authentication before E2B
 * terminates the runner.
 */
export const VERIFIER_RUN_API_KEY_TTL_MS = EVAL_RUN_MAX_AGE_MS + 60 * 60 * 1000;

/** Maximum lifetime of a bug attribution run's API key, counted from minting. */
export const BUG_ATTRIBUTION_RUN_API_KEY_TTL_MS = 4 * 60 * 60 * 1000;
