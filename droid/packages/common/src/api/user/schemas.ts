import { z } from 'zod';

import {
  DAEMON_CHECKOUT_METADATA_PATH_MAX_LENGTH,
  DaemonCheckoutMetadataSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  MISSION_MACHINE_DESCRIPTION_MAX_LENGTH,
  MissionMachineComputerSizeSchema,
  MissionMachineTargetKind,
  MissionRemoteMachineTargetSchema,
  missionMachineListingKey,
  withMissionMachineSize,
  missionMachineTargetKey,
} from '@factory/droid-sdk-core/protocol/session';
import {
  readableListSchema,
  UnknownKindVariantSchema,
  unknownKindVariant,
  wireRole,
  withUnknownVariant,
} from '@factory/droid-sdk-core/protocol/shared';

import { FactoryDroidSessionListItemSchema } from '../../sessionV2/schema';
import { SessionDefaultSettingsSchema } from '../../settings/schema';
import { AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH } from '../organization/agent-profiles/constants';
import { CloudSyncSessionIdSchema } from '../prem/schemas';
import {
  SandboxEnvironmentTargetSelectorConstraintSchema,
  SandboxEnvironmentSelectorAliasConstraintSchema,
} from '../v0/environments/schemas';
import { ExecutionTemplateIdSchema } from '../v0/templates/schemas';
import {
  CODE_REVIEW_VIEW_NAME_MAX_LENGTH,
  CODE_REVIEW_VIEW_QUERY_MAX_LENGTH,
  DEFAULT_SESSION_SIDEBAR_HIDDEN_HEADER_ITEMS,
  MAX_COMPACTION_TOKEN_LIMIT,
  SESSION_SIDEBAR_CHECKOUT_HEADS_SAVE_MAX,
  SESSION_SIDEBAR_LAYOUT_IDS_MAX,
  SESSION_SIDEBAR_SECTION_NAME_MAX_LENGTH,
  SESSION_SIDEBAR_VIEW_NAME_MAX_LENGTH,
  USER_MISSION_MACHINES_MAX,
} from './constants';
import { SessionSidebarBuiltInSection } from './enums';

const MAX_MODEL_ID_LENGTH = 512;
const SESSION_SIDEBAR_CHECKOUT_BRANCH_MAX_LENGTH = 1024;
const SESSION_SIDEBAR_CHECKOUT_MACHINE_ID_MAX_LENGTH = 256;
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
 * the default machine resolve themselves.
 */
export const UserMissionMachineSchema = z
  .object({
    // Tag readers keep unknown target fields; saved defaults never store them.
    target: MissionRemoteMachineTargetSchema,
    description: UserMissionMachineDescriptionSchema,
  })
  .strict();

/** A template default under the field released clients read. */
const UserMissionDefaultTemplateSchema = z
  .object({
    templateId: z.string().trim().min(1),
    description: UserMissionMachineDescriptionSchema,
  })
  .strict();

const [MissionComputerTargetSchema, MissionTemplateTargetSchema] =
  MissionRemoteMachineTargetSchema.options;

/**
 * A size as read back in the released view: one this version cannot parse
 * reads as the size launches get by default.
 */
const MissionMachineComputerSizeReadSchema =
  MissionMachineComputerSizeSchema.optional().catch(undefined);

/**
 * A size as read back in `current`, which a replace save sends back whole:
 * read exactly, keeping keys a later version adds, or not at all.
 */
const MissionMachineComputerSizeExactReadSchema =
  MissionMachineComputerSizeSchema.passthrough().optional();

/**
 * A machine as read back. Clients save the settings whole, so keys a later
 * version adds are kept for the save to send back.
 */
function userMissionMachineReadSchema<Size extends z.ZodTypeAny>(size: Size) {
  return z
    .object({
      target: z.discriminatedUnion('kind', [
        MissionComputerTargetSchema.passthrough(),
        MissionTemplateTargetSchema.passthrough(),
      ]),
      description: z.string(),
      /** Served only in `current`, on environment machines. */
      size,
    })
    .passthrough();
}

const UserMissionMachineReadSchema = userMissionMachineReadSchema(
  MissionMachineComputerSizeReadSchema
);

/**
 * A machine of `current`. A target kind this version doesn't know reads as
 * such and then fails the machine, so `current` drops out whole rather than
 * a save sending the list back without it.
 */
const UserMissionMachineExactReadSchema = userMissionMachineReadSchema(
  MissionMachineComputerSizeExactReadSchema
)
  .extend({
    target: withUnknownVariant(
      UserMissionMachineReadSchema.shape.target,
      UnknownKindVariantSchema,
      unknownKindVariant
    ),
  })
  .transform((machine, context) => {
    if (machine.target.kind === 'unknown') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message:
          'A machine of the current list has a target this version cannot read.',
      });
      return z.NEVER;
    }
    return { ...machine, target: machine.target };
  });

/**
 * A default machine as read back. One whose target this version cannot
 * read, such as a kind added later, reads as no default rather than failing
 * the whole settings.
 */
const UserMissionDefaultMachineReadSchema = UserMissionMachineReadSchema.extend(
  {
    target: withUnknownVariant(
      UserMissionMachineReadSchema.shape.target,
      UnknownKindVariantSchema,
      unknownKindVariant
    ),
  }
)
  .optional()
  .transform((machine) =>
    machine === undefined || machine.target.kind === 'unknown'
      ? undefined
      : { ...machine, target: machine.target }
  );

/**
 * Folds a template default, served under `defaultTemplate` because released
 * readers keep it, into `defaultMachine`. Keys a later version adds to
 * `defaultTemplate` stay on the machine, so a save sends them back.
 */
function foldDefaultTemplate<
  Settings extends {
    defaultTemplate?: { templateId: string; description: string };
    defaultMachine?: z.infer<typeof UserMissionMachineSchema>;
  },
>({
  defaultTemplate,
  defaultMachine,
  ...settings
}: Settings): Omit<Settings, 'defaultTemplate' | 'defaultMachine'> & {
  defaultMachine?: z.infer<typeof UserMissionMachineSchema>;
} {
  if (defaultMachine !== undefined) return { ...settings, defaultMachine };
  if (defaultTemplate === undefined) return settings;
  const { templateId, description, ...extensions } = defaultTemplate;
  return {
    ...settings,
    defaultMachine: {
      ...extensions,
      target: { kind: MissionMachineTargetKind.Template, templateId },
      description,
    },
  };
}

const ONLY_ENVIRONMENT_SIZES_MESSAGE =
  'Only environment machines have a computer size.';

/** A machine with its computer size, as the one-list Mission Defaults store it. */
export const UserMissionMachineWithSizeSchema = UserMissionMachineSchema.extend(
  {
    /** Environment machines only; absent: the size launches get by default. */
    size: MissionMachineComputerSizeSchema.optional(),
  }
)
  .strip()
  .superRefine(({ target, size }, context) => {
    if (size && target.kind !== MissionMachineTargetKind.Template) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['size'],
        message: ONLY_ENVIRONMENT_SIZES_MESSAGE,
      });
    }
  });

/**
 * A user's Mission Defaults as one list with sizes, stored apart from the
 * released `missionDefaultSettings`. The default machine is an entry like
 * the others; an environment may repeat at different sizes.
 */
export const UserMissionDefaultSettingsWithSizesSchema = wireRole(
  z
    .object({
      remoteDelegationEnabled: z.boolean(),
      defaultMachine: UserMissionMachineWithSizeSchema.optional(),
      orchestratorCompactionTokenLimit:
        CloudCompactionTokenLimitSchema.optional(),
      machines: z
        .array(UserMissionMachineWithSizeSchema)
        .max(
          USER_MISSION_MACHINES_MAX,
          `Mission defaults can list at most ${USER_MISSION_MACHINES_MAX} machines, counting each computer size of an environment.`
        ),
    })
    .superRefine(({ defaultMachine, machines }, ctx) => {
      const seen = new Set<string>(
        defaultMachine
          ? [
              missionMachineListingKey(
                withMissionMachineSize(
                  defaultMachine.target,
                  defaultMachine.size
                )
              ),
            ]
          : []
      );
      machines.forEach(({ target, size }, index) => {
        const key = missionMachineListingKey(
          withMissionMachineSize(target, size)
        );
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['machines', index, 'target'],
            message: size
              ? 'Each machine can be listed only once at each size.'
              : 'Each machine can be listed only once.',
          });
        }
        seen.add(key);
      });
    }),
  'write'
);

/**
 * A user's Missions 2.0 defaults for one org. Shape check only: that each
 * target is one the user may run agents on needs lookups and is the save
 * handler's job. Reads never re-validate stored data.
 */
export const UserMissionDefaultSettingsSchema = wireRole(
  z
    .object({
      /** Off means missions start with no machines beyond the orchestrator's. */
      remoteDelegationEnabled: z.boolean(),
      /**
       * A template default is saved and served here, not in `defaultMachine`,
       * so released readers keep it. Reads fold it into `defaultMachine`.
       */
      defaultTemplate: UserMissionDefaultTemplateSchema.optional(),
      /**
       * The machine a user's missions start their orchestrator on, and that
       * agents run on when the orchestrator names none. A default released
       * readers cannot parse, such as a computer, is served only to clients
       * that ask with `includeDefaultMachine`. Absent until the user picks
       * one; missions then start without a default machine.
       */
      defaultMachine: UserMissionMachineSchema.optional(),
      /**
       * Context tokens an orchestrator may use before compacting, whatever its
       * model. Running orchestrators read it live rather than from the mission
       * tag; absent means DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT.
       */
      orchestratorCompactionTokenLimit:
        CloudCompactionTokenLimitSchema.optional(),
      machines: z
        .array(UserMissionMachineSchema)
        .max(USER_MISSION_MACHINES_MAX),
    })
    .strict()
    .transform(foldDefaultTemplate)
    .superRefine(({ defaultMachine, machines }, ctx) => {
      // The default machine is already one of the mission's machines, so an
      // additional entry for it would show the orchestrator the same machine twice.
      const seen = new Set<string>(
        defaultMachine ? [missionMachineTargetKey(defaultMachine.target)] : []
      );
      machines.forEach(({ target }, index) => {
        const key = missionMachineTargetKey(target);
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['machines', index, 'target'],
            message: 'Each machine can be listed only once.',
          });
        }
        seen.add(key);
      });
    }),
  'write'
);

/**
 * The settings as clients read them: no limits or duplicate checks, and keys
 * a later backend adds are kept so a save sends them back. Each part is
 * `exact` or tolerant: a tolerant read skips a machine, a default or a size
 * this version cannot read, for display.
 */
function userMissionDefaultSettingsReadSchema({ exact }: { exact: boolean }) {
  const size = exact
    ? MissionMachineComputerSizeExactReadSchema
    : MissionMachineComputerSizeReadSchema;
  return (
    z
      .object({
        remoteDelegationEnabled: z.boolean(),
        defaultTemplate: z
          .object({ templateId: z.string(), description: z.string(), size })
          .passthrough()
          .optional(),
        defaultMachine: exact
          ? UserMissionMachineExactReadSchema.optional()
          : UserMissionDefaultMachineReadSchema,
        orchestratorCompactionTokenLimit: z
          .number()
          .int()
          .positive()
          .optional(),
        machines: exact
          ? z.array(UserMissionMachineExactReadSchema)
          : readableListSchema(UserMissionMachineReadSchema),
      })
      .passthrough()
      // Typed by its known keys, which `Omit` over the passthrough index
      // signature would drop; the other keys still pass through.
      .transform(
        (
          settings: z.infer<
            typeof UserMissionDefaultSettingsWithSizesSchema
          > & {
            defaultTemplate?: {
              templateId: string;
              description: string;
              size?: z.infer<typeof MissionMachineComputerSizeSchema>;
            };
          }
        ): z.infer<typeof UserMissionDefaultSettingsWithSizesSchema> =>
          foldDefaultTemplate(settings)
      )
  );
}

const UserMissionDefaultSettingsReadSchema =
  userMissionDefaultSettingsReadSchema({ exact: false });

/**
 * The revision of the one list, the basis a `replace` save names, and
 * the one list itself, each environment machine with its optional `size`
 * and the default under `defaultMachine`. Null settings: nothing is saved.
 * Read exactly, since a replace save sends it back whole: a revision kept
 * beside a partly read list would erase what the read left out.
 */
const UserMissionDefaultSettingsCurrentSchema = z.object({
  revision: z.string(),
  settings: userMissionDefaultSettingsReadSchema({ exact: true }).nullable(),
});

export const GetUserMissionDefaultSettingsResponseSchema = z.object({
  /**
   * The released view: no sizes, each machine once. Null until the user
   * saves; clients fall back to DEFAULT_USER_MISSION_DEFAULT_SETTINGS.
   */
  settings: UserMissionDefaultSettingsReadSchema.nullable(),
  updatedAt: z.number().nullable(),
  /**
   * Sent to clients that ask with `includeDefaultMachine` by a backend that
   * saves a computer as the default machine. A backend without it drops a
   * computer default from a save, so clients offer one only when this is set.
   */
  computerDefaultSupported: z.boolean().optional(),
  /**
   * Sent by a backend that stores sizes, unless the stored sizes are
   * unreadable to it. Clients edit this list and save it whole with
   * `{ replace: { basis: revision, settings } }`; without it they can save
   * only the released `{ settings }`, which keeps the sizes they never saw.
   * One this version cannot read exactly is dropped whole, with its basis.
   */
  current: UserMissionDefaultSettingsCurrentSchema.optional().catch(undefined),
});

/** Body for `PUT /api/user/settings/mission-defaults`; replaces the stored settings wholesale. */
const UserMissionDefaultEnvironmentRequestSchema = z
  .object({
    environmentId: UserMissionDefaultTemplateSchema.shape.templateId.optional(),
    templateId: UserMissionDefaultTemplateSchema.shape.templateId.optional(),
    description: UserMissionMachineDescriptionSchema,
    /** Read only in a `replace` save, as on `defaultMachine`. */
    size: MissionMachineComputerSizeSchema.strip().optional(),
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
    return {
      environmentId,
      description: target.description,
      ...(target.size && { size: target.size }),
    };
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

const UserMissionMachineRequestSchema = UserMissionMachineSchema.extend({
  target: UserMissionMachineTargetRequestSchema,
  /**
   * Environment machines only, and read only in a `replace` save;
   * absent: the size launches get by default.
   */
  size: MissionMachineComputerSizeSchema.strip().optional(),
}).strip();

const UserMissionDefaultSettingsRequestSchema =
  UserMissionDefaultSettingsSchema.innerType()
    .innerType()
    .omit({
      defaultTemplate: true,
      defaultMachine: true,
      machines: true,
    })
    .extend({
      defaultMachine: UserMissionMachineRequestSchema.optional(),
      /** Released settings input only; read as `defaultMachine`. */
      defaultEnvironment: UserMissionDefaultEnvironmentRequestSchema.optional(),
      /** Released settings input only; read as `defaultMachine`. */
      defaultTemplate: UserMissionDefaultEnvironmentRequestSchema.optional(),
      machines: z
        .array(UserMissionMachineRequestSchema)
        .max(USER_MISSION_MACHINES_MAX),
    })
    .strip()
    .transform(
      ({ defaultTemplate, defaultEnvironment, ...settings }, context) => {
        if (
          defaultTemplate !== undefined &&
          defaultEnvironment !== undefined &&
          JSON.stringify(defaultTemplate) !== JSON.stringify(defaultEnvironment)
        ) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['defaultEnvironment'],
            message: 'defaultEnvironment conflicts with defaultTemplate.',
          });
        }
        const released = defaultEnvironment ?? defaultTemplate;
        if (released === undefined) return settings;
        if (settings.defaultMachine !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['defaultMachine'],
            message: `Send defaultMachine or ${defaultEnvironment !== undefined ? 'defaultEnvironment' : 'defaultTemplate'}, not both.`,
          });
          return settings;
        }
        return {
          ...settings,
          defaultMachine: {
            target: {
              kind: 'environment' as const,
              environmentId: released.environmentId,
            },
            description: released.description,
            ...(released.size && { size: released.size }),
          },
        };
      }
    );

/**
 * The released save: the settings without sizes, merged into the stored
 * one list so the sizes and repeats the client never saw survive.
 */
export const UpdateUserMissionDefaultSettingsRequestSchema = z
  .object({ settings: UserMissionDefaultSettingsRequestSchema })
  .strip();

/**
 * A save of the whole one list, sizes included, accepted only while the
 * stored list still has the revision `basis` (`current.revision` of the
 * read the client edited); otherwise the save gets a 409 with the current
 * GET body and writes nothing. A backend that predates it refuses the body
 * because `settings` is missing, so it never commits part of the save.
 */
export const ReplaceUserMissionDefaultSettingsRequestSchema = z
  .object({
    replace: z
      .object({
        basis: z.string().min(1),
        settings: UserMissionDefaultSettingsRequestSchema,
      })
      .strip(),
  })
  .strip();

/**
 * Whether Droid decides which untagged messages to answer in multiplayer
 * sessions and workstreams this user starts. Off means it answers every
 * message. The org's `multiplayer_ambient_mode` config still has to be on
 * for ambient mode to run at all.
 */
export const UserAmbientDefaultSettingsSchema = z.object({
  sessions: z.boolean(),
  workstreams: z.boolean(),
});

export const GetUserAmbientDefaultSettingsResponseSchema = z.object({
  /** Null until the user saves; clients fall back to DEFAULT_USER_AMBIENT_DEFAULT_SETTINGS. */
  settings: UserAmbientDefaultSettingsSchema.nullable(),
});

/**
 * Body for `PUT /api/user/settings/ambient-defaults`. Only the scopes sent
 * change, so saves of different scopes never overwrite each other.
 */
export const UpdateUserAmbientDefaultSettingsRequestSchema = z.object({
  settings: UserAmbientDefaultSettingsSchema.partial().refine(
    (settings) =>
      settings.sessions !== undefined || settings.workstreams !== undefined,
    { message: 'At least one ambient default is required.' }
  ),
});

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
export const SavedViewIdSchema = z.string().uuid();

export const SavedViewIdParamsSchema = z.object({
  viewId: SavedViewIdSchema,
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
  id: SavedViewIdSchema,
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

export const DeleteSavedViewResponseSchema = z.object({
  /** False when no view had the id, such as one another device deleted. */
  deleted: z.boolean(),
});

/**
 * A named Code Review search the user saved, as stored and served. The
 * query is the whole search, the pull requests it covers included. A view
 * written by newer code may exceed today's save limits, so this schema
 * enforces none.
 */
export const UserCodeReviewViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  /**
   * The query as typed. Clients that predate one of its qualifiers mark it
   * unsupported instead of dropping it, so saving the view again keeps it.
   */
  query: z.string(),
});

/** Body for saving a new view, answered with the stored view. */
export const CreateUserCodeReviewViewRequestSchema = z.object({
  id: SavedViewIdSchema,
  name: z.string().trim().min(1).max(CODE_REVIEW_VIEW_NAME_MAX_LENGTH),
  query: z.string().max(CODE_REVIEW_VIEW_QUERY_MAX_LENGTH),
});

/** Save limits the server enforces, sent so clients need not compile them in. */
export const CodeReviewViewLimitsSchema = SessionSidebarViewLimitsSchema.extend(
  {
    /** Longest query, in characters. */
    maxQueryLength: z.number(),
  }
);

export const GetUserCodeReviewViewsResponseSchema = z.object({
  /** Oldest first, the order the inbox lists their tabs; empty until the user saves one. */
  views: z.array(UserCodeReviewViewSchema),
  limits: CodeReviewViewLimitsSchema,
});

/** Body for renaming a view or changing its query; fields left out stay as saved. */
export const UpdateUserCodeReviewViewRequestSchema =
  CreateUserCodeReviewViewRequestSchema.pick({
    name: true,
    query: true,
  }).partial();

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

/**
 * The `HEAD` the session sidebar last read for one directory on one of the
 * user's machines: the checkout holding the directory, and its branch or, on
 * a detached HEAD, its commit. As stored and served, without limits. The
 * browser also keeps this shape in local storage.
 */
export const SessionSidebarCheckoutHeadSchema = wireRole(
  DaemonCheckoutMetadataSchema.pick({
    cwd: true,
    checkoutPath: true,
    branch: true,
    detachedSha: true,
  }).extend({ machineId: z.string() }),
  'read'
);

// As long as a daemon checkout read accepts.
const SessionSidebarCheckoutPathSchema = z
  .string()
  .min(1)
  .max(DAEMON_CHECKOUT_METADATA_PATH_MAX_LENGTH);

/** One directory on one of the user's machines, as a save names it. */
export const SessionSidebarCheckoutDirectorySchema = z.object({
  machineId: z
    .string()
    .min(1)
    .max(SESSION_SIDEBAR_CHECKOUT_MACHINE_ID_MAX_LENGTH),
  cwd: SessionSidebarCheckoutPathSchema,
});

/** A head as a save carries it, within Prem's limits. */
export const SessionSidebarCheckoutHeadSaveSchema =
  SessionSidebarCheckoutDirectorySchema.extend({
    checkoutPath: SessionSidebarCheckoutPathSchema.optional(),
    branch: z
      .string()
      .min(1)
      .max(SESSION_SIDEBAR_CHECKOUT_BRANCH_MAX_LENGTH)
      .optional(),
    detachedSha: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
  });

/**
 * What one checkout read changed: heads Prem does not hold yet, each
 * replacing the head Prem holds for its machine and directory, and the
 * directories whose `HEAD` the read could no longer find, whose heads Prem
 * drops.
 */
export const SaveSessionSidebarCheckoutHeadsRequestSchema = z
  .object({
    heads: z.array(SessionSidebarCheckoutHeadSaveSchema),
    forgotten: z.array(SessionSidebarCheckoutDirectorySchema),
  })
  .refine(
    ({ heads, forgotten }) => {
      const count = heads.length + forgotten.length;
      return count > 0 && count <= SESSION_SIDEBAR_CHECKOUT_HEADS_SAVE_MAX;
    },
    {
      message: `A save covers 1 to ${SESSION_SIDEBAR_CHECKOUT_HEADS_SAVE_MAX} directories.`,
    }
  );

/**
 * Whether Prem keeps the user's checkout heads. It keeps none for an
 * organization that keeps session content off Prem (CMEK, or cloud session
 * sync off): it then serves none and drops what is saved, and the sidebar
 * keeps heads only in the browser.
 */
export const SaveSessionSidebarCheckoutHeadsResponseSchema = z.object({
  stored: z.boolean(),
});

/** The user's most recently saved checkout heads, oldest first. */
export const GetSessionSidebarCheckoutHeadsResponseSchema =
  SaveSessionSidebarCheckoutHeadsResponseSchema.extend({
    heads: readableListSchema(SessionSidebarCheckoutHeadSchema),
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
