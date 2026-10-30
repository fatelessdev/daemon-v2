import { z } from 'zod';

import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';

import {
  DEFAULT_SESSION_SIDEBAR_HIDDEN_HEADER_ITEMS,
  MAX_COMPACTION_TOKEN_LIMIT,
  SESSION_SIDEBAR_LAYOUT_IDS_MAX,
  SESSION_SIDEBAR_SECTION_NAME_MAX_LENGTH,
  SESSION_SIDEBAR_VIEW_NAME_MAX_LENGTH,
  USER_MISSION_MACHINES_MAX,
} from './constants';
import { SessionSidebarBuiltInSection } from './enums';
import { MISSION_MACHINE_DESCRIPTION_MAX_LENGTH } from '../../session/tags/constants';
import { MissionMachineTargetKind } from '../../session/tags/enums';
import { MissionRemoteMachineTargetSchema } from '../../session/tags/schema';
import { FactoryDroidSessionListItemSchema } from '../../sessionV2/schema';
import { SessionDefaultSettingsSchema } from '../../settings/schema';
import { AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH } from '../organization/agent-profiles/constants';
import { CloudSyncSessionIdSchema } from '../prem/schemas';
import {
  SandboxEnvironmentTargetSelectorConstraintSchema,
  SandboxEnvironmentSelectorAliasConstraintSchema,
} from '../v0/environments/schemas';
import { ExecutionTemplateIdSchema } from '../v0/templates/schemas';

const MAX_MODEL_ID_LENGTH = 512;
const MAX_USER_SESSION_USAGE_SESSIONS = 100;

const CloudModelIdSchema = z.string().min(1).max(MAX_MODEL_ID_LENGTH);
const CloudCompactionTokenLimitSchema = z
  .number()
  .int()
  .positive()
  .max(MAX_COMPACTION_TOKEN_LIMIT);

export const CloudUserSessionDefaultSettingsSchema =
  SessionDefaultSettingsSchema.pick({
    model: true,
    reasoningEffort: true,
    interactionMode: true,
    autonomyLevel: true,
    specModeModel: true,
    specModeReasoningEffort: true,
  }).extend({
    model: CloudModelIdSchema.optional(),
    specModeModel: CloudModelIdSchema.optional(),
    compactionTokenLimit: CloudCompactionTokenLimitSchema.optional(),
    compactionTokenLimitPerModel: z
      .record(CloudModelIdSchema, CloudCompactionTokenLimitSchema)
      .optional(),
    compactionModel: CloudModelIdSchema.optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
  });

const StrictCloudUserSessionDefaultSettingsSchema =
  CloudUserSessionDefaultSettingsSchema.strict();

export const GetUserSessionDefaultSettingsResponseSchema = z.object({
  settings: CloudUserSessionDefaultSettingsSchema.nullable(),
  updatedAt: z.number().nullable(),
});

export const UpdateUserSessionDefaultSettingsRequestSchema = z
  .object({
    settings: StrictCloudUserSessionDefaultSettingsSchema,
  })
  .strict();

export { GetUserSessionDefaultSettingsResponseSchema as UpdateUserSessionDefaultSettingsResponseSchema };

/**
 * A user's defaults for work delegated to Factory from surfaces like Slack
 * or Teams. Reasoning is always paired with a personal model so it can be
 * validated against that model's supported efforts. The delegation kickoff
 * resolvers re-validate `model` against org policy at resolution time.
 */
const UserDelegationModelDefaultSettingsSchema =
  SessionDefaultSettingsSchema.pick({
    reasoningEffort: true,
  }).extend({
    model: CloudModelIdSchema,
    /**
     * Where DM starts run, as the user: a computer the user owns, or an
     * environment to provision a new computer from. Null clears; omission
     * preserves. Non-empty is enforced on write only, so a stored value
     * never makes the whole settings object unreadable.
     */
    privateMachineId: z.string().nullable().optional(),
    /** Shared starts retain the org service account. Null clears; omission preserves. */
    sharedExecutionTemplateId: ExecutionTemplateIdSchema.shape.templateId
      .nullable()
      .optional(),
    instructions: z
      .string()
      .trim()
      .max(AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH)
      .optional(),
  });

const EmptyUserDelegationDefaultSettingsSchema = z.object({
  model: z.never().optional(),
  reasoningEffort: z.never().optional(),
  instructions: UserDelegationModelDefaultSettingsSchema.shape.instructions,
  privateMachineId:
    UserDelegationModelDefaultSettingsSchema.shape.privateMachineId,
  sharedExecutionTemplateId:
    UserDelegationModelDefaultSettingsSchema.shape.sharedExecutionTemplateId,
});

// Not strict: older and newer servers read the same stored settings, so an
// unknown key is stripped rather than discarding the user's defaults.
export const UserDelegationDefaultSettingsSchema = z.union([
  UserDelegationModelDefaultSettingsSchema,
  EmptyUserDelegationDefaultSettingsSchema,
]);

export const GetUserDelegationDefaultSettingsResponseSchema = z.object({
  settings: UserDelegationDefaultSettingsSchema.nullable(),
  updatedAt: z.number().nullable(),
});

function resolveUserEnvironmentSelectorAlias<
  Value extends string | null | undefined,
>(
  {
    canonical,
    legacy,
    canonicalField = 'environmentId',
    legacyField = 'executionTemplateId',
  }: {
    canonical: Value;
    legacy: Value;
    canonicalField?: z.input<
      typeof SandboxEnvironmentSelectorAliasConstraintSchema
    >['canonicalField'];
    legacyField?: z.input<
      typeof SandboxEnvironmentSelectorAliasConstraintSchema
    >['legacyField'];
  },
  context: z.RefinementCtx
): Value {
  const result = SandboxEnvironmentSelectorAliasConstraintSchema.safeParse({
    canonical,
    legacy,
    canonicalField,
    legacyField,
  });
  if (!result.success)
    for (const issue of result.error.issues) context.addIssue(issue);
  return canonical !== undefined ? canonical : legacy;
}

const UserDelegationEnvironmentAliasFields = {
  privateMachineId: z.string().trim().min(1).nullable().optional(),
  sharedEnvironmentId: z.string().trim().min(1).nullable().optional(),
  /** Released HTTP alias only, never part of the parsed command. */
  sharedExecutionTemplateId: z.string().trim().min(1).nullable().optional(),
};
const UserDelegationDefaultSettingsRequestSchema = z
  .union([
    UserDelegationModelDefaultSettingsSchema.extend(
      UserDelegationEnvironmentAliasFields
    ).strip(),
    EmptyUserDelegationDefaultSettingsSchema.extend(
      UserDelegationEnvironmentAliasFields
    ).strip(),
  ])
  .transform(({ sharedExecutionTemplateId, ...settings }, context) => {
    const sharedEnvironmentId = resolveUserEnvironmentSelectorAlias(
      {
        canonical: settings.sharedEnvironmentId,
        legacy: sharedExecutionTemplateId,
        canonicalField: 'sharedEnvironmentId',
        legacyField: 'sharedExecutionTemplateId',
      },
      context
    );
    return {
      ...settings,
      ...(sharedEnvironmentId !== undefined ? { sharedEnvironmentId } : {}),
    };
  });

export const UpdateUserDelegationDefaultSettingsRequestSchema = z
  .object({
    settings: UserDelegationDefaultSettingsRequestSchema,
  })
  .strip();

export { GetUserDelegationDefaultSettingsResponseSchema as UpdateUserDelegationDefaultSettingsResponseSchema };

// Required here, unlike in the tag: it is the only thing the orchestrator
// has to choose a machine by.
const UserMissionMachineDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(MISSION_MACHINE_DESCRIPTION_MAX_LENGTH);

/**
 * One machine a user adds to every mission they start. The tag's `label` is
 * not stored: the wizard derives it from the machine's current name at
 * mission start (`newMissionMachineLabel`), so renames and collisions with
 * the default template resolve themselves.
 */
export const UserMissionMachineSchema = z
  .object({
    target: MissionRemoteMachineTargetSchema,
    description: UserMissionMachineDescriptionSchema,
  })
  .strict();

/** The template a user's missions delegate to first. */
export const UserMissionDefaultTemplateSchema = z
  .object({
    templateId: z.string().trim().min(1),
    description: UserMissionMachineDescriptionSchema,
  })
  .strict();

/**
 * A user's Missions 2.0 defaults for one org. Shape check only: that each
 * target is one the user may run agents on needs lookups and is the save
 * handler's job. Reads never re-validate stored data.
 */
export const UserMissionDefaultSettingsSchema = z
  .object({
    /** Off means missions start with no machines beyond the orchestrator's. */
    remoteDelegationEnabled: z.boolean(),
    /** Absent until the user picks one; missions then start without a default machine. */
    defaultTemplate: UserMissionDefaultTemplateSchema.optional(),
    /**
     * Context tokens an orchestrator may use before compacting, whatever its
     * model. Running orchestrators read it live rather than from the mission
     * tag; absent means DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT.
     */
    orchestratorCompactionTokenLimit:
      CloudCompactionTokenLimitSchema.optional(),
    machines: z.array(UserMissionMachineSchema).max(USER_MISSION_MACHINES_MAX),
  })
  .strict()
  .superRefine(({ defaultTemplate, machines }, ctx) => {
    // The default template is already one of the mission's machines, so an
    // additional entry for it would show the orchestrator the same machine twice.
    const seen = new Set<string>(
      defaultTemplate ? [`template:${defaultTemplate.templateId}`] : []
    );
    machines.forEach(({ target }, index) => {
      const key =
        target.kind === MissionMachineTargetKind.Computer
          ? `computer:${target.computerId}`
          : `template:${target.templateId}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['machines', index, 'target'],
          message: 'Each machine can be listed only once.',
        });
      }
      seen.add(key);
    });
  });

export const GetUserMissionDefaultSettingsResponseSchema = z.object({
  /** Null until the user saves; clients fall back to DEFAULT_USER_MISSION_DEFAULT_SETTINGS. */
  settings: UserMissionDefaultSettingsSchema.nullable(),
  updatedAt: z.number().nullable(),
});

/** Body for `PUT /api/user/settings/mission-defaults`; replaces the stored settings wholesale. */
const UserMissionDefaultEnvironmentRequestSchema = z
  .object({
    environmentId: UserMissionDefaultTemplateSchema.shape.templateId.optional(),
    templateId: UserMissionDefaultTemplateSchema.shape.templateId.optional(),
    description: UserMissionMachineDescriptionSchema,
  })
  .transform(({ templateId, ...target }, context) => {
    const environmentId = resolveUserEnvironmentSelectorAlias(
      {
        canonical: target.environmentId,
        legacy: templateId,
        legacyField: 'templateId',
      },
      context
    );
    if (environmentId === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['environmentId'],
        message: 'An environment id is required.',
      });
      return z.NEVER;
    }
    return { environmentId, description: target.description };
  });

const UserMissionMachineTargetRequestFieldsSchema = z.discriminatedUnion(
  'kind',
  [
    MissionRemoteMachineTargetSchema.options[0].strip(),
    MissionRemoteMachineTargetSchema.options[1].strip(),
    z
      .object({
        kind: z.literal('environment'),
        environmentId: z.string().trim().min(1),
      })
      .strip(),
  ]
);

const [firstMissionTargetFields, ...remainingMissionTargetFields] =
  UserMissionMachineTargetRequestFieldsSchema.options;
const UserMissionMachineTargetRequestSchema = z
  .discriminatedUnion('kind', [
    firstMissionTargetFields.passthrough(),
    ...remainingMissionTargetFields.map((fields) => fields.passthrough()),
  ])
  .superRefine((target, context) => {
    const result =
      SandboxEnvironmentTargetSelectorConstraintSchema.safeParse(target);
    if (!result.success)
      for (const issue of result.error.issues) context.addIssue(issue);
  })
  .transform((target, context) => {
    const result =
      UserMissionMachineTargetRequestFieldsSchema.safeParse(target);
    if (!result.success) {
      for (const issue of result.error.issues) context.addIssue(issue);
      return z.NEVER;
    }
    return result.data;
  })
  .transform((target, context) => {
    if (target.kind !== MissionMachineTargetKind.Template) return target;
    const environmentId = target.templateId.trim();
    if (environmentId.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['templateId'],
        message: 'An environment id is required.',
      });
      return z.NEVER;
    }
    return { kind: 'environment' as const, environmentId };
  });

export const UpdateUserMissionDefaultSettingsRequestSchema = z
  .object({
    settings: UserMissionDefaultSettingsSchema.innerType()
      .omit({ defaultTemplate: true, machines: true })
      .extend({
        defaultEnvironment:
          UserMissionDefaultEnvironmentRequestSchema.optional(),
        /** Released settings input only; stripped from the canonical command. */
        defaultTemplate: UserMissionDefaultEnvironmentRequestSchema.optional(),
        machines: z
          .array(
            UserMissionMachineSchema.extend({
              target: UserMissionMachineTargetRequestSchema,
            }).strip()
          )
          .max(USER_MISSION_MACHINES_MAX),
      })
      .strip()
      .transform(({ defaultTemplate, ...settings }, context) => {
        if (
          defaultTemplate !== undefined &&
          settings.defaultEnvironment !== undefined &&
          JSON.stringify(defaultTemplate) !==
            JSON.stringify(settings.defaultEnvironment)
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['defaultEnvironment'],
            message: 'defaultEnvironment conflicts with defaultTemplate.',
          });
        }
        const defaultEnvironment =
          settings.defaultEnvironment ?? defaultTemplate;
        return {
          ...settings,
          ...(defaultEnvironment !== undefined ? { defaultEnvironment } : {}),
        };
      })
      .superRefine(({ defaultEnvironment, machines }, context) => {
        const seen = new Set(
          defaultEnvironment
            ? [`environment:${defaultEnvironment.environmentId}`]
            : []
        );
        machines.forEach(({ target }, index) => {
          const key =
            target.kind === 'environment'
              ? `environment:${target.environmentId}`
              : `computer:${target.computerId}`;
          if (seen.has(key))
            context.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['machines', index, 'target'],
              message: 'Each machine can be listed only once.',
            });
          seen.add(key);
        });
      }),
  })
  .strip();

const SessionSidebarViewOptionSchema = z.string().min(1).max(64);
const SessionSidebarViewOptionsSchema = z
  .array(SessionSidebarViewOptionSchema)
  .max(32);
const SessionSidebarViewFilterKeysSchema = z
  .array(z.string().min(1).max(2048))
  .max(200);

/**
 * The settings fields a saved view applies. Stored and served views share
 * them with the save request, which alone puts limits on their values.
 */
function sessionSidebarViewSettingsSchema(
  option: z.ZodString,
  options: z.ZodArray<z.ZodString>,
  filterKeys: z.ZodArray<z.ZodString>
) {
  return z.object({
    visibleFields: options.optional(),
    lastActivityFilter: option,
    showRegularSessions: z.boolean(),
    showExecSessions: z.boolean(),
    showAutomationSessions: z.boolean(),
    /**
     * Current clients always hide Software Factory sessions and write false;
     * older clients still read it as their Software Factory filter.
     */
    showSoftwareFactorySessions: z.boolean().optional(),
    showEvaluationTrialSessions: z.boolean().optional(),
    showCodeReviewSessions: z.boolean().optional(),
    showDelegationSessions: z.boolean().optional(),
    projectFilterKeys: filterKeys,
    computerFilterKeys: filterKeys,
    statusFilterKeys: options.optional(),
    pullRequestFilterKeys: options.optional(),
    groupBy: option,
    groupOrder: option.optional(),
    sortBy: option,
  });
}

/**
 * The sidebar settings a saved view applies, as stored and served. The
 * component library owns the option enums (group by, sort by, fields, ...),
 * so their values are plain strings here: clients read a value they do not
 * know as the default. Keys this schema lacks are dropped.
 */
export const UserSessionSidebarViewSettingsSchema =
  sessionSidebarViewSettingsSchema(
    z.string(),
    z.array(z.string()),
    z.array(z.string())
  );

/**
 * The settings a save request may carry: Prem keeps accepting options a
 * newer client adds, within bounds on each value.
 */
const SaveSessionSidebarViewSettingsSchema = sessionSidebarViewSettingsSchema(
  SessionSidebarViewOptionSchema,
  SessionSidebarViewOptionsSchema,
  SessionSidebarViewFilterKeysSchema
);

/** Picked by the client, so it can list and edit a view before its save returns. */
export const SessionSidebarViewIdSchema = z.string().uuid();

export const SessionSidebarViewIdParamsSchema = z.object({
  viewId: SessionSidebarViewIdSchema,
});

/**
 * A named sidebar view the user saved, with the icon they picked for it, as
 * stored and served. A view written by newer code may exceed today's save
 * limits, so this schema enforces none.
 */
export const UserSessionSidebarViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string(),
  settings: UserSessionSidebarViewSettingsSchema,
});

/** Body for saving a new view, answered with the stored view. */
export const CreateUserSessionSidebarViewRequestSchema = z.object({
  id: SessionSidebarViewIdSchema,
  name: z.string().trim().min(1).max(SESSION_SIDEBAR_VIEW_NAME_MAX_LENGTH),
  icon: SessionSidebarViewOptionSchema,
  settings: SaveSessionSidebarViewSettingsSchema,
});

/** Save limits the server enforces, sent so clients need not compile them in. */
export const SessionSidebarViewLimitsSchema = z.object({
  /** Views a user may keep in one org. */
  maxViews: z.number(),
  /** Longest view name, in characters. */
  maxNameLength: z.number(),
});

export const GetUserSessionSidebarViewsResponseSchema = z.object({
  /** Oldest first, the order the views menu lists them; empty until the user saves one. */
  views: z.array(UserSessionSidebarViewSchema),
  limits: SessionSidebarViewLimitsSchema,
});

/** Body for renaming one view or changing its icon; its settings stay as saved. */
export const UpdateUserSessionSidebarViewRequestSchema =
  CreateUserSessionSidebarViewRequestSchema.pick({ name: true, icon: true });

export const DeleteUserSessionSidebarViewResponseSchema = z.object({
  /** False when no view had the id, such as one another device deleted. */
  deleted: z.boolean(),
});

/**
 * The sidebar's section order and hidden items, as stored and served. Ids
 * are plain strings: a client skips ids it does not know and writes them
 * back unchanged. Keys newer Prem code stored pass through, and Prem keeps
 * them when older code saves.
 */
export const UserSessionSidebarLayoutSchema = z
  .object({
    /**
     * Built-in and custom section ids in display order. A built-in missing
     * here goes to its default place and a custom section just before
     * Recent.
     */
    sectionOrder: z.array(z.string()).default([]),
    hiddenSectionIds: z.array(z.string()).default([]),
    /**
     * Navigation buttons the user hid. A layout never saved hides the
     * default ones; a button added later shows until the user hides it.
     */
    hiddenHeaderItems: z
      .array(z.string())
      .default(() => [...DEFAULT_SESSION_SIDEBAR_HIDDEN_HEADER_ITEMS]),
    /**
     * Navigation buttons in display order. A button missing here goes to its
     * default place.
     */
    headerItemOrder: z.array(z.string()).default([]),
  })
  .passthrough();

const SessionSidebarLayoutIdsSchema = z
  .array(z.string().min(1).max(64))
  .max(SESSION_SIDEBAR_LAYOUT_IDS_MAX);

/** The layout a save request may carry, within bounds on each list. */
const SaveSessionSidebarLayoutSchema = z.object({
  sectionOrder: SessionSidebarLayoutIdsSchema,
  hiddenSectionIds: SessionSidebarLayoutIdsSchema.refine(
    (ids) => !ids.includes(SessionSidebarBuiltInSection.Recent),
    'Recent lists every session no other section claims and cannot be hidden.'
  ),
  hiddenHeaderItems: SessionSidebarLayoutIdsSchema,
  headerItemOrder: SessionSidebarLayoutIdsSchema,
});

/** Largest value the layout's Postgres `integer` revision column holds. */
const SESSION_SIDEBAR_LAYOUT_REVISION_MAX = 2_147_483_647;

/** A saved layout and the revision a save must name to replace it. */
export const UserSessionSidebarLayoutStateSchema = z.object({
  /** Goes up by one with each save; 0 until the user saves a layout. */
  revision: z.number(),
  layout: UserSessionSidebarLayoutSchema,
});

/**
 * Body replacing the layout. A save made against an older revision is
 * refused, so a device holding a stale layout cannot undo another's edit.
 */
export const UpdateUserSessionSidebarLayoutRequestSchema = z.object({
  expectedRevision: z
    .number()
    .int()
    .nonnegative()
    .max(SESSION_SIDEBAR_LAYOUT_REVISION_MAX),
  layout: SaveSessionSidebarLayoutSchema,
});

/** Picked by the client, so it can show and fill a section before its save returns. */
export const SessionSidebarSectionIdSchema = z.string().uuid();

export const SessionSidebarSectionIdParamsSchema = z.object({
  sectionId: SessionSidebarSectionIdSchema,
});

/**
 * A section the user created and moves sessions into by hand, as stored and
 * served. One written by newer code may exceed today's limits, so this
 * schema enforces none.
 */
export const UserSessionSidebarSectionSchema = z.object({
  id: z.string(),
  name: z.string(),
});

/** Body for creating a custom section, answered with the stored section. */
export const CreateUserSessionSidebarSectionRequestSchema = z.object({
  id: SessionSidebarSectionIdSchema,
  name: z.string().trim().min(1).max(SESSION_SIDEBAR_SECTION_NAME_MAX_LENGTH),
});

/** Body for renaming a custom section. */
export const UpdateUserSessionSidebarSectionRequestSchema =
  CreateUserSessionSidebarSectionRequestSchema.pick({ name: true });

export const DeleteUserSessionSidebarSectionResponseSchema = z.object({
  /** False when no section had the id, such as one another device deleted. */
  deleted: z.boolean(),
});

export const SessionSidebarMemberSessionIdParamsSchema = z.object({
  sessionId: CloudSyncSessionIdSchema,
});

/** A session the user moved into a custom section; each session is in at most one. */
export const UserSessionSidebarSectionMemberSchema = z.object({
  sessionId: z.string(),
  sectionId: z.string(),
});

/** Body moving a session into a custom section, out of any other. */
export const SetUserSessionSidebarSectionMemberRequestSchema = z.object({
  sectionId: SessionSidebarSectionIdSchema,
});

export const DeleteUserSessionSidebarSectionMemberResponseSchema = z.object({
  /** False when the session was in no custom section. */
  deleted: z.boolean(),
});

/** Limits the server enforces, sent so clients need not compile them in. */
export const SessionSidebarCustomizationLimitsSchema = z.object({
  /** Custom sections a user may keep in one org. */
  maxSections: z.number(),
  /** Longest custom section name, in characters. */
  maxSectionNameLength: z.number(),
});

/**
 * Everything the sidebar needs to apply the user's customization: the
 * layout, custom sections oldest first, and which section holds each
 * session. Sessions the user owns or that are shared with them are left out
 * once archived, deleted, or purged; a shared session counts as archived
 * once the user archives it, not when its owner does. Any other filed
 * session is listed whatever its state. For each section's most recently
 * filed members, up to a server limit, `sessions` holds the ones the user
 * owns or that are shared with them, as the session list shows them, so a
 * section can list sessions older than the list's first page. A section,
 * member, or session this client cannot read is skipped rather than failing
 * the whole read.
 */
export const GetUserSessionSidebarCustomizationResponseSchema =
  UserSessionSidebarLayoutStateSchema.extend({
    sections: readableListSchema(UserSessionSidebarSectionSchema),
    members: readableListSchema(UserSessionSidebarSectionMemberSchema),
    // Not strict, so a field a newer server adds does not drop the session.
    sessions: readableListSchema(FactoryDroidSessionListItemSchema.strip()),
    limits: SessionSidebarCustomizationLimitsSchema,
  });

export const UserSessionUsageTimeRangeSchema = z.enum(['7d', '30d', '90d']);

const RecentUserSessionUsageRequestSchema = z
  .object({
    mode: z.literal('recent'),
    sessionIds: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_USER_SESSION_USAGE_SESSIONS)
      .refine(
        (sessionIds) => new Set(sessionIds).size === sessionIds.length,
        'sessionIds must be unique'
      ),
  })
  .strict();

const TopUserSessionUsageRequestSchema = z
  .object({
    mode: z.literal('top'),
    timeRange: UserSessionUsageTimeRangeSchema,
    snapshotTime: z.string().datetime(),
  })
  .strict();

/**
 * Hydrates one page of a `top` ranking the caller holds; never re-ranks.
 */
const HydrateUserSessionUsageRequestSchema =
  RecentUserSessionUsageRequestSchema.extend({
    mode: z.literal('hydrate'),
  });

export const UserSessionUsageRequestSchema = z.discriminatedUnion('mode', [
  RecentUserSessionUsageRequestSchema,
  TopUserSessionUsageRequestSchema,
  HydrateUserSessionUsageRequestSchema,
]);
