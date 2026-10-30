import {
  SLACK_CHANNEL_PATTERN_MAX_LENGTH,
  SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH,
  SlackChannelPatternError,
  SlackMessageSource,
} from '@factory/common/integrations';
import { MetaError } from '@factory/logging/errors';
import { validateSlackChannelPattern } from '@factory/utils/integrations';

import { fetchSlackChannelDirectory } from '@/api/slackChannels';

import type {
  SlackChannelListItem,
  SlackChannelsResponse,
} from '@factory/common/api/backend';
import type {
  Automation,
  AutomationTriggerConfig,
  SlackChannelConfig,
} from '@factory/common/api/v0/automations';
import type {
  SlackAutomationEditFields,
  SlackMessageSourceInput,
} from '@factory/droid-sdk-core/protocol/droid';

// Shapes the Slack `triggerConfig` the automation tools create and edit:
// resolving channel references, validating wildcard rules, mapping the tool's
// sender filter to the API enum, and merging add/remove edits into a stored
// config. `automationService` coordinates when these run; the rules for what
// they produce live here.

// Tool inputs reach the executor unparsed, so the enum the schema advertises
// is enforced again here: an unknown value must fail rather than widen the
// trigger to every message.
export function toSlackMessageSource(
  source: SlackMessageSourceInput
): SlackMessageSource {
  switch (source) {
    case 'anyone':
      return SlackMessageSource.Anyone;
    case 'humans':
      return SlackMessageSource.Humans;
    case 'bots':
      return SlackMessageSource.Bots;
    default:
      throw new MetaError(
        'messageSource must be one of "anyone", "humans", or "bots"',
        {
          reason: 'remote_automation_slack_invalid_message_source',
          data: { messageSource: source },
        }
      );
  }
}

// Worded for the tool's fields; the backend's own 400 for the same rule talks
// about the web's channel picker.
const CHANNEL_PATTERN_ERROR_MESSAGES: Record<SlackChannelPatternError, string> =
  {
    [SlackChannelPatternError.Empty]: 'must not be blank',
    [SlackChannelPatternError.NoWildcard]:
      'must contain "*"; name an exact channel in slackChannels instead',
    [SlackChannelPatternError.TooLong]: `must be at most ${SLACK_CHANNEL_PATTERN_MAX_LENGTH} characters`,
    [SlackChannelPatternError.TooBroad]: `must contain at least ${SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH} characters that are not "*", so it names something narrower than the whole workspace`,
  };

// Same check the backend applies on create, run first so a malformed rule
// fails before the channel lookup and the POST.
export function validateSlackChannelPatterns(patterns: string[]): string[] {
  return patterns.map((pattern) => {
    const trimmed = pattern.trim();
    const error = validateSlackChannelPattern(trimmed);
    if (error) {
      throw new MetaError(
        `Channel pattern "${trimmed}" ${CHANNEL_PATTERN_ERROR_MESSAGES[error]}.`,
        {
          reason: 'remote_automation_slack_pattern_invalid',
          data: { error },
        }
      );
    }
    return trimmed;
  });
}

/**
 * One channel as the model reads it, `#name (id, public|private[, ...])`:
 * the same line in a channel listing, a closest-match error, and an
 * ambiguity error, so the model matches them up. `flags` are appended after
 * the visibility (the listing marks the channels an automation already
 * triggers on).
 */
export function describeSlackChannel(
  channel: SlackChannelListItem,
  flags: readonly string[] = []
): string {
  const details = [
    channel.id,
    channel.is_private ? 'private' : 'public',
    ...flags,
  ];
  return `#${channel.name} (${details.join(', ')})`;
}

const MAX_CLOSEST_CHANNEL_MATCHES = 5;
/** How a caller gets every channel to choose from. */
const CHOOSE_CHANNELS_HINT =
  'Call again with only chooseSlackChannels: true (plus trigger and executionLocation on a create) to have the user choose from every channel the app can see.';

/**
 * The channels a Slack automation can trigger on: every channel the Factory
 * Slack app can see, in the directory's order, minus archived ones (they
 * post nothing, and `SlackListChannels` hides them too). Private channels
 * are the ones the current user belongs to. This is what
 * `chooseSlackChannels: true` on CreateAutomation / EditAutomation offers and
 * what channel references resolve against.
 */
export async function listSlackChannelChoices(): Promise<SlackChannelsResponse> {
  const directory = await fetchSlackChannelDirectory();
  return {
    ...directory,
    channels: directory.channels.filter((channel) => !channel.is_archived),
  };
}

function toSlackChannelConfig(
  channel: SlackChannelListItem
): SlackChannelConfig {
  return {
    channelId: channel.id,
    channelName: channel.name,
    isPrivate: channel.is_private,
  };
}

/**
 * Resolves the caller's channel references (`#name`, `name`, or a channel id)
 * against the channels the Factory Slack app can see, the same list
 * `listSlackChannelChoices` returns. An id matches exactly; a name matches
 * case-insensitively. Names are not guaranteed unique (a private and a public
 * channel can share one), so an ambiguous name is surfaced with every
 * candidate's id rather than silently picking one, and a reference the app
 * cannot see fails instead of persisting a channel no message will ever
 * arrive from.
 */
export async function resolveSlackChannels(
  references: string[]
): Promise<SlackChannelConfig[]> {
  if (references.length === 0) {
    return [];
  }
  const { channels } = await listSlackChannelChoices();
  const resolved = new Map<string, SlackChannelConfig>();
  for (const reference of references) {
    const query = reference.trim().replace(/^#/, '');
    const byId = channels.find((channel) => channel.id === query);
    if (byId) {
      resolved.set(byId.id, toSlackChannelConfig(byId));
      continue;
    }
    const normalizedName = query.toLowerCase();
    const matches = channels.filter(
      (channel) => channel.name.toLowerCase() === normalizedName
    );
    if (matches.length === 1) {
      resolved.set(matches[0].id, toSlackChannelConfig(matches[0]));
      continue;
    }
    if (matches.length === 0) {
      // A near miss (a typo, a missing suffix) is answered with the channels
      // it could have meant, so the caller rarely needs the full list. The
      // directory is sorted by name, so the matches are ranked before the cut:
      // otherwise short names the query contains would crowd out the channel
      // it nearly names.
      const closest = channels
        .filter((channel) => {
          const name = channel.name.toLowerCase();
          return name.includes(normalizedName) || normalizedName.includes(name);
        })
        .map((channel) => ({ channel, name: channel.name.toLowerCase() }))
        .toSorted(
          (a, b) =>
            Number(b.name.startsWith(normalizedName)) -
              Number(a.name.startsWith(normalizedName)) ||
            Math.abs(a.name.length - normalizedName.length) -
              Math.abs(b.name.length - normalizedName.length) ||
            a.name.localeCompare(b.name)
        )
        .slice(0, MAX_CLOSEST_CHANNEL_MATCHES)
        .map(({ channel }) => describeSlackChannel(channel));
      const guidance =
        closest.length > 0
          ? `Closest matches: ${closest.join('; ')}. ${CHOOSE_CHANNELS_HINT}`
          : `${CHOOSE_CHANNELS_HINT} A channel the app has not been invited to never appears: ask the user to run /invite in it.`;
      throw new MetaError(
        `No Slack channel named "${query}" is visible to the Factory Slack app. ${guidance}`,
        {
          reason: 'remote_automation_slack_channel_not_found',
          count: closest.length,
        }
      );
    }
    const candidates = matches
      .map((channel) => describeSlackChannel(channel))
      .join('; ');
    throw new MetaError(
      `Multiple Slack channels are named "${query}": ${candidates}. Ask the user which one to use, then retry with that channel id.`,
      {
        reason: 'remote_automation_slack_channel_ambiguous',
        data: { matchCount: matches.length },
      }
    );
  }
  return [...resolved.values()];
}

function normalizeSlackListEntry(entry: string): string {
  return entry.trim().toLowerCase();
}

/**
 * Add is a union and remove a difference, both case-insensitive: keywords
 * match case-insensitively at run time, and a removal names an entry the
 * user read back, however it was stored. A removal that matches nothing is an
 * error rather than a no-op, so the edit never reports dropping an entry that
 * was never there. Returns undefined when the stored list was absent and
 * stays empty, so the patch does not invent the key.
 */
function mergeSlackList(edit: {
  /** Singular, for messages: "keyword", "channel pattern". */
  label: string;
  existing: string[] | undefined;
  add: string[] | undefined;
  remove: string[] | undefined;
}): string[] | undefined {
  const removals = new Set((edit.remove ?? []).map(normalizeSlackListEntry));
  const current = edit.existing ?? [];
  const stored = new Set(current.map(normalizeSlackListEntry));
  for (const entry of edit.remove ?? []) {
    if (!stored.has(normalizeSlackListEntry(entry))) {
      const configured = current.length > 0 ? current.join(', ') : 'none';
      throw new MetaError(
        `No ${edit.label} "${entry.trim()}" is configured on this automation; current ${edit.label}s: ${configured}.`,
        { reason: 'remote_automation_slack_entry_not_configured' }
      );
    }
  }
  const kept = current.filter(
    (entry) => !removals.has(normalizeSlackListEntry(entry))
  );
  const seen = new Set(kept.map(normalizeSlackListEntry));
  for (const entry of edit.add ?? []) {
    const trimmed = entry.trim();
    if (!seen.has(normalizeSlackListEntry(trimmed))) {
      seen.add(normalizeSlackListEntry(trimmed));
      kept.push(trimmed);
    }
  }
  return edit.existing === undefined && kept.length === 0 ? undefined : kept;
}

function describeConfiguredChannel(channel: SlackChannelConfig): string {
  const visibility =
    channel.isPrivate === undefined
      ? ''
      : `, ${channel.isPrivate ? 'private' : 'public'}`;
  return `#${channel.channelName} (${channel.channelId}${visibility})`;
}

/**
 * Removals match a stored channel by id or case-insensitive name, since the
 * caller may have read either back, and run before the additions so the
 * Slack lookup is skipped when a removal already fails. A name shared by
 * several stored channels is ambiguous, as on the add side: the caller is
 * given every candidate's id rather than having all of them dropped.
 */
async function mergeSlackChannels(edit: {
  existing: SlackChannelConfig[];
  add: string[] | undefined;
  remove: string[] | undefined;
}): Promise<SlackChannelConfig[]> {
  const toQuery = (reference: string): string =>
    reference.trim().replace(/^#/, '');
  let channels = edit.existing;
  for (const reference of edit.remove ?? []) {
    const query = toQuery(reference);
    const byId = channels.find((channel) => channel.channelId === query);
    const normalizedName = query.toLowerCase();
    const matches = byId
      ? [byId]
      : channels.filter(
          (channel) => channel.channelName.toLowerCase() === normalizedName
        );
    if (matches.length === 0) {
      const configured =
        channels.map(describeConfiguredChannel).join(', ') || 'none';
      throw new MetaError(
        `Channel "${query}" is not configured on this automation; current channels: ${configured}.`,
        { reason: 'remote_automation_slack_channel_not_configured' }
      );
    }
    if (matches.length > 1) {
      const candidates = matches.map(describeConfiguredChannel).join('; ');
      throw new MetaError(
        `Multiple configured channels are named "${query}": ${candidates}. Ask the user which one to remove, then retry with that channel id.`,
        {
          reason: 'remote_automation_slack_channel_ambiguous',
          data: { matchCount: matches.length },
        }
      );
    }
    const [removed] = matches;
    channels = channels.filter(
      (channel) => channel.channelId !== removed.channelId
    );
  }
  if (edit.add?.length) {
    const known = new Set(channels.map((channel) => channel.channelId));
    const added = (await resolveSlackChannels(edit.add)).filter(
      (channel) => !known.has(channel.channelId)
    );
    channels = [...channels, ...added];
  }
  return channels;
}

type SlackTriggerConfigEditInput = SlackAutomationEditFields & {
  /** A prompt edit is mirrored into `customPrompt`; see below. */
  prompt?: string;
};

/**
 * A Slack `triggerConfig` patch replaces the whole stored object, so the
 * stored config is carried over and only the edited lists and knobs change.
 * `channels` is always sent in full: the backend rebuilds its channel routing
 * index from the patch, so an absent list would unroute every channel.
 * Channel patterns start from the denormalized `triggerChannelPatterns` when
 * the nested list is absent: the backend keeps those rules in force across a
 * patch that omits `channelPatterns` (an older client's config write), so
 * they are the effective rules an add or remove must build on.
 */
export async function buildSlackTriggerConfigUpdate(
  existing: Pick<Automation, 'id' | 'triggerConfig' | 'triggerChannelPatterns'>,
  input: SlackTriggerConfigEditInput
): Promise<AutomationTriggerConfig> {
  const config = existing.triggerConfig ?? {};
  // Validated before the channel merge so a malformed pattern fails without
  // the Slack lookup, matching the create path.
  const addedChannelPatterns = input.addSlackChannelPatterns
    ? validateSlackChannelPatterns(input.addSlackChannelPatterns)
    : undefined;
  const channels = await mergeSlackChannels({
    existing: config.channels ?? [],
    add: input.addSlackChannels,
    remove: input.removeSlackChannels,
  });
  const channelPatterns = mergeSlackList({
    label: 'channel pattern',
    existing: config.channelPatterns ?? existing.triggerChannelPatterns,
    add: addedChannelPatterns,
    remove: input.removeSlackChannelPatterns,
  });
  // The backend enforces this on create only; an update that empties both
  // lists would persist an automation no message can ever reach.
  if (channels.length === 0 && !channelPatterns?.length) {
    throw new MetaError(
      'A Slack automation needs at least one channel or channel pattern; add a replacement before removing the last one.',
      {
        reason: 'remote_automation_slack_no_channels_left',
        automationId: existing.id,
      }
    );
  }
  const keywords = mergeSlackList({
    label: 'keyword',
    existing: config.keywords,
    add: input.addKeywords,
    remove: input.removeKeywords,
  });
  const excludedKeywords = mergeSlackList({
    label: 'excluded keyword',
    existing: config.excludedKeywords,
    add: input.addExcludedKeywords,
    remove: input.removeExcludedKeywords,
  });
  const excludedAuthors = mergeSlackList({
    label: 'excluded sender',
    existing: config.excludedAuthors,
    add: input.addExcludedAuthors,
    remove: input.removeExcludedAuthors,
  });
  return {
    ...config,
    channels,
    ...(channelPatterns !== undefined ? { channelPatterns } : {}),
    ...(keywords !== undefined ? { keywords } : {}),
    ...(excludedKeywords !== undefined ? { excludedKeywords } : {}),
    ...(excludedAuthors !== undefined ? { excludedAuthors } : {}),
    ...(input.messageSource !== undefined
      ? { messageSource: toSlackMessageSource(input.messageSource) }
      : {}),
    // Slack runs read `customPrompt`, not the top-level prompt; the web edit
    // page writes both, and a prompt edit that skipped this one would report
    // a change no run ever sees.
    ...(input.prompt !== undefined ? { customPrompt: input.prompt } : {}),
  };
}
