import { constants } from 'node:buffer';

import {
  MessageContentBlockType,
  type ContentBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarnOnce } from '@factory/logging';

import {
  deferredToolLines,
  resolveEffectiveToolContext,
} from '@/agent/deferredTools';
import { generateToolsFromRegistry } from '@/agent/tools';
import { splitSystemReminders } from '@/commands/contextUtils';
import { getToolExecutionSurfacePolicy } from '@/repl/settings';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getSessionService } from '@/services/SessionService';
import { formatSkillEntry } from '@/skills/skillListingRenderer';
import { ContextPartName } from '@/utils/enums';
import type { MeasuredPart, MeasuredToolContext } from '@/utils/types';

import type { CustomDroid, Skill } from '@factory/common/settings';
import type {
  LLMToolDescriptor,
  LLMToolSpec,
} from '@factory/droid-core/tools/types';

// JSON.stringify rewrites quotes, backslashes, controls and lone surrogates.
// `\p{Cc}` also covers U+007F-U+009F, which JSON.stringify leaves alone, so those
// strings are copied where they could be elided: allocation only, same length.
const MAY_ESCAPE = /["\\\p{Cc}\p{Cs}]/u;
// Below this, eliding a string saves little over copying it.
const MIN_ELIDED_LENGTH = 128;

/**
 * `JSON.stringify(value).length` without copying long strings that need no
 * escaping, such as base64 payloads: they serialize as `""` and their length
 * is added back. A value that cannot be serialized costs nothing.
 */
function countJsonLength(value: unknown): number {
  let elided = 0;
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (
        typeof item !== 'string' ||
        item.length < MIN_ELIDED_LENGTH ||
        MAY_ESCAPE.test(item)
      ) {
        return item;
      }
      elided += item.length;
      return '';
    });
    const length = (json?.length ?? 0) + elided;
    // JSON.stringify throws rather than build a string longer than the runtime
    // allows.
    return length > constants.MAX_STRING_LENGTH ? 0 : length;
  } catch {
    return 0;
  }
}

function measureToolSpecChars(tool: LLMToolSpec): number {
  return (
    (tool.name ?? '').length +
    (tool.description ?? '').length +
    countJsonLength(tool.input_schema)
  );
}

async function resolveMeasuredToolContext(): Promise<{
  tools: LLMToolSpec[];
  hidden: LLMToolDescriptor[];
  deferredToolsReminder: string;
  /** The listing line of each deferred tool, as the reminder carries it. */
  listingLines: ReadonlyMap<LLMToolDescriptor, string>;
  /** The MCP server of each tool one serves, by the tool's spec. */
  serverOf: ReadonlyMap<LLMToolSpec, string | undefined>;
}> {
  const sessionId = getSessionService().getCurrentSessionId();
  const allTools = await generateToolsFromRegistry({ sessionId });
  const surfacePolicy = getToolExecutionSurfacePolicy();

  return {
    ...resolveEffectiveToolContext({
      allTools,
      loaded: getDeferredToolsService().getLoaded(sessionId),
      surfacePolicy,
    }),
    listingLines: deferredToolLines(allTools, surfacePolicy),
    serverOf: new Map(
      allTools.map((tool) => [tool.spec, tool.mcpIdentity?.serverName])
    ),
  };
}

const NO_TOOLS: Awaited<ReturnType<typeof resolveMeasuredToolContext>> = {
  tools: [],
  hidden: [],
  deferredToolsReminder: '',
  listingLines: new Map(),
  serverOf: new Map(),
};

/**
 * What the next request's tools cost. Each exposed schema counts in full,
 * an MCP tool's under its server. A hidden deferred tool costs only its line
 * in the deferred-tools listing: an MCP tool's line counts under its server,
 * and the rest of the listing is one first-party part. A tool inventory that
 * fails to resolve measures as no tools and warns once per process, like the
 * other inputs to the `/context` breakdown.
 */
export async function measureToolContext(): Promise<MeasuredToolContext> {
  const { tools, hidden, deferredToolsReminder, listingLines, serverOf } =
    await resolveMeasuredToolContext().catch((error: unknown) => {
      logWarnOnce(
        'contextBreakdown:toolContext',
        '[contextBreakdown] Failed to resolve the tool context; measuring no tools',
        { cause: error }
      );
      return NO_TOOLS;
    });
  const firstParty: MeasuredPart[] = [];
  const servers = new Map<string, MeasuredPart[]>();
  const addMcp = (server: string, part: MeasuredPart) => {
    const parts = servers.get(server);
    if (parts) parts.push(part);
    else servers.set(server, [part]);
  };

  for (const tool of tools) {
    const part = { name: tool.name, chars: measureToolSpecChars(tool) };
    const server = serverOf.get(tool);
    if (server) addMcp(server, part);
    else firstParty.push(part);
  }

  let hiddenMcpLineChars = 0;
  for (const tool of hidden) {
    const server = tool.mcpIdentity?.serverName;
    if (!server) continue;
    const chars = listingLines.get(tool)?.length ?? 0;
    hiddenMcpLineChars += chars;
    addMcp(server, { name: tool.spec.name, chars });
  }
  const listingChars = deferredToolsReminder.length - hiddenMcpLineChars;
  if (listingChars > 0) {
    firstParty.push({
      name: ContextPartName.DeferredTools,
      chars: listingChars,
    });
  }

  return {
    tools: firstParty,
    mcpServers: [...servers].map(([name, parts]) => ({ name, tools: parts })),
  };
}

/**
 * Characters a conversation content block costs. System reminders inside
 * text are excluded: callers measure them separately via
 * splitSystemReminders.
 */
export function measureContentBlockChars(block: ContentBlock): number {
  switch (block.type) {
    case MessageContentBlockType.Text:
      return splitSystemReminders(block.text).rest.length;
    case MessageContentBlockType.Thinking:
      return block.thinking.length;
    case MessageContentBlockType.ToolResult: {
      const c = block.modelContent ?? block.content;
      return typeof c === 'string' ? c.length : countJsonLength(c);
    }
    case MessageContentBlockType.ToolUse:
      return block.name.length + countJsonLength(block.input);
    default:
      return countJsonLength(block);
  }
}

export function measureDroidDescriptionChars(droid: CustomDroid): number {
  const desc = droid.metadata.description ?? '';
  const name = droid.metadata.name;
  const locationLabel = droid.location === 'project' ? 'project' : 'personal';
  // Matches buildDroidSection() in taskToolDescription.ts
  return `• **${name}** — ${desc} (location: ${locationLabel})`.length;
}

export function measureSkillEntryChars(skill: Skill): number {
  return formatSkillEntry(skill).length;
}
