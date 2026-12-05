import { existsSync } from 'fs';

import {
  SYSTEM_NOTIFICATION_END,
  SYSTEM_NOTIFICATION_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { approxTokensFromChars } from '@factory/utils/llm';
import { cleanMessage, toolResultText } from '@factory/utils/messages';
import { sanitizeSkillName } from '@factory/utils/skills';
import { decodeHtmlEntities } from '@factory/utils/text';

import type { AttachedImagePath } from '@/core/types';
import { parseAttachedImagePathReminder } from '@/core/userMessageInjection';
import type {
  PreviousRetention,
  RetainedImage,
  RetainedLists,
  RetainedSpec,
} from '@/hooks/compaction/types';
import type { getSessionService } from '@/services/SessionService';
import {
  getSpecApprovalComment,
  parseExitSpecModeResult,
} from '@/utils/specApprovalMessage';

const MAX_RETAINED_SKILLS = 50;
const MAX_RETAINED_IMAGES = 20;
const IMAGE_EXCERPT_CHARS = 80;

const SKILL_RELOAD_INSTRUCTION =
  'If you are about to perform a task related to any of these skills, re-invoke the skill using the Skill tool first to reload its full instructions.';
const LEGACY_SKILLS_HEADER =
  'The following skills were active before compaction:';
const LEGACY_SKILL_LINE_PREFIX = 'Previously loaded skill:';

// Summarizers carry legacy blocks forward reworded ("If about to ... this
// skill, re-invoke it via the Skill tool ..."), with blank lines between the
// parts, or keep only the skill lines with a note appended. Any line may
// carry markdown decoration, including a heading marker.
const LEGACY_RELOAD_LINE = `[ \\t>*_#-]*If\\b[^\\n]*\\bre-invoke\\b[^\\n]*\\bSkill tool\\b[^\\n]*`;
const LEGACY_SKILL_LINE = `[ \\t>*_#-]*${LEGACY_SKILL_LINE_PREFIX}[^\\n]*`;

/**
 * Legacy skills text as compactions wrote it into summary text before the
 * lists moved out of it, including copies a summarizer carried forward: a
 * header with any reload and skill lines after it, a reload line followed by
 * skill lines, or a skill line on its own line. Leading newlines go with it
 * so removal does not leave a gap; a mention inside a sentence is kept.
 */
const LEGACY_SKILLS_PATTERN = new RegExp(
  `(?:\\n+|^)[ \\t>*_#-]*${LEGACY_SKILLS_HEADER}[^\\n]*` +
    `(?:\\n+(?:${LEGACY_RELOAD_LINE}|${LEGACY_SKILL_LINE}))*` +
    `|(?:\\n+|^)(?:${LEGACY_RELOAD_LINE}(?:\\n+${LEGACY_SKILL_LINE})+|${LEGACY_SKILL_LINE})`,
  'g'
);

interface SkillLoad {
  name: string;
  at: number;
}

/** Content blocks of a message; very old transcripts can hold other shapes. */
function blocksOf(
  message: FactoryDroidMessage
): FactoryDroidMessage['content'] {
  return Array.isArray(message.content) ? message.content : [];
}

type RetentionSessionService = Pick<
  ReturnType<typeof getSessionService>,
  'loadLatestCompactionSummary'
>;

/**
 * The latest compaction boundary in the transcript, of any kind, whose lists
 * seed the next compaction's. `fallback` stands in when the transcript has
 * none on disk.
 */
async function loadPreviousRetention(
  sessionService: RetentionSessionService,
  sessionId: string,
  fallback?: PreviousRetention
): Promise<PreviousRetention | undefined> {
  const latest = await sessionService.loadLatestCompactionSummary(sessionId);
  return latest
    ? {
        text: latest.summaryText,
        createdAt: latest.timestamp,
        retainedSkills: latest.retainedSkills,
        retainedImages: latest.retainedImages,
        retainedSpec: latest.retainedSpec,
      }
    : fallback;
}

function hasLegacySkillsText(text: string): boolean {
  return (
    text.includes(LEGACY_SKILLS_HEADER) ||
    text.includes(LEGACY_SKILL_LINE_PREFIX)
  );
}

export function stripLegacySkillsBlocks(text: string): string {
  if (!hasLegacySkillsText(text)) return text;
  const stripped = text.replace(LEGACY_SKILLS_PATTERN, '');
  return stripped === text ? text : stripped.trim();
}

function skillNameKey(name: string): string {
  return sanitizeSkillName(name) || name;
}

function dedupeSkillNames(names: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    const key = skillNameKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

/**
 * Skill names from legacy skills text, in the order they were listed. A
 * skill line names one skill first, possibly after the closing markdown of a
 * bold label; a summarizer may append a note after it.
 */
export function extractLegacySkillNames(text: string): string[] {
  if (!hasLegacySkillsText(text)) return [];
  const names: string[] = [];
  for (const block of text.match(LEGACY_SKILLS_PATTERN) ?? []) {
    const lines = block.split('\n');
    const header = lines.find((line) => line.includes(LEGACY_SKILLS_HEADER));
    for (const match of header?.matchAll(/"([^"]+)"/g) ?? []) {
      names.push(match[1]);
    }
    for (const line of lines) {
      const index = line.indexOf(LEGACY_SKILL_LINE_PREFIX);
      if (index === -1) continue;
      const name = line
        .slice(index + LEGACY_SKILL_LINE_PREFIX.length)
        .replace(/^[\s`"'*_]+/, '')
        .split(/\s/)[0]
        .replace(/[`"'*_.,;:]+$/g, '');
      if (name) names.push(name);
    }
  }
  return dedupeSkillNames(names);
}

const SKILL_HEADER = /<skill\s([^>]*)>\s*(?:<name>([^<]+)<\/name>)?/;
const SKILL_BLOCK = /<skill\s[^>]*>[\s\S]*?<\/skill>/;
const SKILL_BLOCKS = new RegExp(SKILL_BLOCK.source, 'g');
const SYSTEM_NOTIFICATION = new RegExp(
  `${SYSTEM_NOTIFICATION_START}[\\s\\S]*?${SYSTEM_NOTIFICATION_END}`,
  'g'
);

type SkillHeader = Omit<SkillLoad, 'at'>;

/**
 * What the first `<skill>` header in `text` gives: the name from the opening
 * tag's `name` attribute (Skill tool and `/review` format), else from the
 * `<name>` element right after it (slash command format). Anything further
 * in is the skill's body.
 */
function skillHeader(text: string): SkillHeader | undefined {
  const header = SKILL_HEADER.exec(text);
  if (!header) return undefined;
  const attribute = (key: string): string | undefined => {
    const value = new RegExp(`(?:^|\\s)${key}="([^"]+)"`).exec(header[1])?.[1];
    return value && decodeHtmlEntities(value);
  };
  const name = attribute('name') ?? header[2];
  return name ? { name } : undefined;
}

/**
 * Headers of the named `<skill>` blocks in a user message's text, in order.
 * Droid adds each block in a system notification of its own, as the first
 * block there; later blocks in it are examples quoted in the skill's
 * instructions, which are not escaped. Outside notifications every block
 * counts.
 */
function skillBlockHeaders(text: string): SkillHeader[] {
  const headersIn = (segment: string): SkillHeader[] =>
    [...segment.matchAll(SKILL_BLOCKS)].flatMap((match) => {
      const header = skillHeader(match[0]);
      return header ? [header] : [];
    });
  const headers: SkillHeader[] = [];
  let outsideStart = 0;
  for (const notification of text.matchAll(SYSTEM_NOTIFICATION)) {
    headers.push(...headersIn(text.slice(outsideStart, notification.index)));
    const block = SKILL_BLOCK.exec(notification[0]);
    const header = block ? skillHeader(block[0]) : undefined;
    if (header) headers.push(header);
    outsideStart = notification.index + notification[0].length;
  }
  headers.push(...headersIn(text.slice(outsideStart)));
  return headers;
}

/**
 * Successful skill loads in message history, in message order: Skill tool
 * calls with a non-error result (including ones nested in a Script, which
 * only the unfiltered history holds) and `<skill>` blocks in user messages,
 * which skill slash commands and `/review` add. Neither ever sends a
 * message marked `literalText`, whose sender wrote all of its text, so a
 * block in one is no load. A Skill
 * tool load takes the skill's own name from its result's block, so a name
 * the model typed differently is listed as the skill is named.
 */
function collectSkillLoadsFromMessages(
  messages: readonly FactoryDroidMessage[]
): SkillLoad[] {
  const loads: SkillLoad[] = [];
  const skillToolUses = new Map<string, string>();
  for (const message of messages) {
    for (const block of blocksOf(message)) {
      if (
        message.role === MessageRole.Assistant &&
        block.type === MessageContentBlockType.ToolUse &&
        block.name === 'Skill'
      ) {
        const skill: unknown = block.input.skill;
        if (typeof skill === 'string' && skill) {
          skillToolUses.set(block.id, skill);
        }
      }
      if (block.type === MessageContentBlockType.ToolResult && !block.isError) {
        const typedName = skillToolUses.get(block.toolUseId);
        const result = typedName && toolResultText(block.content);
        if (typedName && result) {
          loads.push({
            name: typedName,
            ...skillHeader(result),
            at: message.createdAt,
          });
        }
      }
      if (
        message.role === MessageRole.User &&
        !message.literalText &&
        block.type === MessageContentBlockType.Text
      ) {
        for (const header of skillBlockHeaders(block.text)) {
          loads.push({ ...header, at: message.createdAt });
        }
      }
    }
  }
  return loads;
}

/**
 * Names of every skill loaded in the session, most recent load first. Starts
 * from the previous boundary's list (or the names in its legacy skills block,
 * listed in first-load order, when it predates stored lists) and folds in
 * the loads found in history; history before the boundary may overlap it.
 */
export function buildRetainedSkills(params: {
  previous: PreviousRetention | undefined;
  messages: readonly FactoryDroidMessage[];
}): string[] {
  const { previous } = params;
  const seed =
    previous?.retainedSkills ??
    extractLegacySkillNames(previous?.text ?? '').reverse();

  // A stored list already orders every load up to its boundary, including
  // loads history does not show, so a load from before the boundary keeps the
  // list's position rather than moving ahead of later ones.
  const boundaryAt =
    previous?.retainedSkills && previous.createdAt
      ? Date.parse(previous.createdAt)
      : Number.NaN;
  const seedKeys = new Set(seed.map(skillNameKey));
  const messageLoads = collectSkillLoadsFromMessages(params.messages).filter(
    (load) => !(load.at <= boundaryAt && seedKeys.has(skillNameKey(load.name)))
  );

  const loadNames = messageLoads.map((load) => load.name);

  return dedupeSkillNames([...loadNames.reverse(), ...seed]).slice(
    0,
    MAX_RETAINED_SKILLS
  );
}

/** Paths in the note Droid adds to a user message that has attachments. */
function attachedImagePaths(message: FactoryDroidMessage): AttachedImagePath[] {
  for (const block of blocksOf(message)) {
    if (block.type !== MessageContentBlockType.Text) continue;
    const paths = parseAttachedImagePathReminder(block.text);
    if (paths) return paths;
  }
  return [];
}

/**
 * The start of what the user typed in a message, on one line, without the
 * blocks Droid adds to it: system reminders, and the skill or command
 * instructions a slash command sends in a system notification.
 */
function userTextExcerpt(message: FactoryDroidMessage): string {
  const text = blocksOf(message)
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text
        ? [cleanMessage(block.text)]
        : []
    )
    .filter(Boolean)
    .join(' ');
  // Code points, so a cut never splits a surrogate pair.
  const chars = Array.from(text);
  return chars.length > IMAGE_EXCERPT_CHARS
    ? `${chars.slice(0, IMAGE_EXCERPT_CHARS).join('').trimEnd()}…`
    : text;
}

/**
 * Images the user attached, most recent message first and in note order
 * within a message. Only user messages carry the attachment note, so images
 * that tools or Scripts returned are not included. A message marked
 * `literalText` carries none: a note in it is its sender's text.
 */
function collectAttachedImages(
  messages: readonly FactoryDroidMessage[]
): RetainedImage[] {
  const images: RetainedImage[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== MessageRole.User || message.literalText) continue;
    const attached = attachedImagePaths(message);
    if (attached.length === 0) continue;
    const excerpt = userTextExcerpt(message);
    // The note leaves out images that have no saved copy, so it alone can
    // undercount the message's images.
    const imageCount = Math.max(
      blocksOf(message).filter(
        (block) => block.type === MessageContentBlockType.Image
      ).length,
      ...attached.map((image) => image.label)
    );
    for (const { label, path } of attached) {
      images.push({
        path,
        excerpt,
        ...(imageCount > 1 ? { imageIndex: label, imageCount } : {}),
      });
    }
  }
  return images;
}

/**
 * Up to {@link MAX_RETAINED_IMAGES} distinct attached images, most recent
 * first: those in history, then the previous boundary's list for images from
 * before it. Images whose saved copy `imageExists` rejects are skipped.
 */
export function buildRetainedImages(params: {
  previous: PreviousRetention | undefined;
  messages: readonly FactoryDroidMessage[];
  imageExists?: (path: string) => boolean;
}): RetainedImage[] {
  const { imageExists = () => true } = params;
  const seen = new Set<string>();
  const result: RetainedImage[] = [];
  for (const image of [
    ...collectAttachedImages(params.messages),
    ...(params.previous?.retainedImages ?? []),
  ]) {
    if (result.length === MAX_RETAINED_IMAGES) break;
    if (seen.has(image.path)) continue;
    seen.add(image.path);
    if (!imageExists(image.path)) continue;
    result.push(image);
  }
  return result;
}

/**
 * The spec an approved ExitSpecMode result carries: its saved file, or the
 * approved text when the save failed, with any comment the user approved it
 * with. Undefined for anything else, including a handoff to a new session,
 * which implements the spec there instead.
 */
function approvedSpecFromResult(
  input: Record<string, unknown>,
  resultText: string
): RetainedSpec | undefined {
  const result = parseExitSpecModeResult(resultText);
  if (!result?.approved || result.handoff?.isNewSession) return undefined;
  const title =
    typeof input.title === 'string' && input.title.trim()
      ? input.title.trim()
      : undefined;
  const comment = getSpecApprovalComment(result);
  const fields = {
    ...(title ? { title } : {}),
    ...(comment ? { comment } : {}),
  };
  if (typeof result.filePath === 'string' && result.filePath.trim()) {
    return { path: result.filePath.trim(), ...fields };
  }
  const plan =
    typeof result.unsavedEditedSpecContent === 'string'
      ? result.unsavedEditedSpecContent
      : input.plan;
  return typeof plan === 'string' && plan.trim()
    ? { plan, ...fields }
    : undefined;
}

/**
 * The latest spec the user approved to implement in this session: the last
 * approved ExitSpecMode call in history, else the previous boundary's, since
 * the approval may be older than the history loaded.
 */
export function buildRetainedSpec(params: {
  previous: PreviousRetention | undefined;
  messages: readonly FactoryDroidMessage[];
}): RetainedSpec | null {
  const calls = new Map<string, Record<string, unknown>>();
  let latest: RetainedSpec | undefined;
  for (const message of params.messages) {
    for (const block of blocksOf(message)) {
      if (
        message.role === MessageRole.Assistant &&
        block.type === MessageContentBlockType.ToolUse &&
        block.name === 'ExitSpecMode'
      ) {
        calls.set(block.id, block.input);
      }
      if (block.type === MessageContentBlockType.ToolResult && !block.isError) {
        const input = calls.get(block.toolUseId);
        const spec = input
          ? approvedSpecFromResult(input, toolResultText(block.content))
          : undefined;
        if (spec) latest = spec;
      }
    }
  }
  return latest ?? params.previous?.retainedSpec ?? null;
}

export function buildRetainedLists(params: {
  /** The latest compaction boundary, if any. */
  previous: PreviousRetention | undefined;
  /** Full history, including rows the model does not see. */
  messages: readonly FactoryDroidMessage[];
  imageExists?: (path: string) => boolean;
}): Required<RetainedLists> {
  return {
    retainedSkills: buildRetainedSkills(params),
    retainedImages: buildRetainedImages(params),
    retainedSpec: buildRetainedSpec(params),
  };
}

/**
 * The code-built lists for a new boundary of any kind: the latest boundary on
 * disk (`fallback` when the transcript has none) folded with the loads and
 * attachments in `messages`. Droid deletes attached images' saved copies when
 * it exits, so images whose copy is gone are dropped here; rendering cannot
 * check, as it must stay a pure function of the stored lists.
 */
export async function prepareRetainedLists(params: {
  sessionService: RetentionSessionService;
  sessionId: string;
  /** Full history, including rows the model does not see. */
  messages: readonly FactoryDroidMessage[];
  fallback?: PreviousRetention;
}): Promise<Required<RetainedLists>> {
  return buildRetainedLists({
    previous: await loadPreviousRetention(
      params.sessionService,
      params.sessionId,
      params.fallback
    ),
    messages: params.messages,
    imageExists: existsSync,
  });
}

/** Keeps a name or path on one line so it cannot add lines of its own. */
function singleLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ');
}

function quotedSkillNames(names: readonly string[]): string {
  return names.map((name) => `"${singleLine(name)}"`).join(', ');
}

function renderImage(image: RetainedImage): string {
  const position = image.imageCount
    ? ` (image ${image.imageIndex} of ${image.imageCount})`
    : '';
  const sentWith = image.excerpt
    ? `sent with "${singleLine(image.excerpt)}"`
    : 'sent with no text';
  return `${singleLine(image.path)}${position}, ${sentWith}`;
}

function renderSpecLine(spec: RetainedSpec): string | undefined {
  if (spec.path) {
    return `The user approved this specification earlier in this session: \`${singleLine(spec.path)}\`. It is the authoritative plan. Re-read it before continuing implementation.`;
  }
  if (!spec.plan) return undefined;
  return `The user approved this specification earlier in this session:\n\n<approved-specification>\n${spec.plan}\n</approved-specification>\n\nIt is the authoritative plan. Re-read it before continuing implementation.`;
}

function renderSpec(spec: RetainedSpec): string | undefined {
  const line = renderSpecLine(spec);
  if (!line || !spec.comment) return line;
  return `${line}\n\nThe user has left a required comment to address in the plan.\n\nUser comment: ${spec.comment}`;
}

/**
 * The code-built lists as they follow a summary, or '' when there are none
 * or the boundary predates stored lists. A pure function of the stored
 * lists: the result is part of the cached first message of every request.
 */
export function renderRetainedLists(lists: RetainedLists | undefined): string {
  const skills = lists?.retainedSkills ?? [];
  const blocks: string[] = [];
  const spec = lists?.retainedSpec ? renderSpec(lists.retainedSpec) : undefined;
  if (spec) blocks.push(spec);
  if (skills.length > 0) {
    blocks.push(
      `Skills loaded earlier in this session, most recent first: ${quotedSkillNames(skills)}.\n${SKILL_RELOAD_INSTRUCTION}`
    );
  }
  const images = lists?.retainedImages ?? [];
  if (images.length > 0) {
    blocks.push(
      [
        `Images the user attached earlier in this session, most recent first (up to ${MAX_RETAINED_IMAGES}). They are temporary copies and may be gone after a restart:`,
        ...images.map((image, index) => `${index + 1}. ${renderImage(image)}`),
      ].join('\n')
    );
  }
  return blocks.join('\n\n');
}

/** Tokens the rendered lists add to the summary message. */
export function estimateRetainedListsTokens(lists: RetainedLists): number {
  const rendered = renderRetainedLists(lists);
  return rendered ? approxTokensFromChars(rendered.length) : 0;
}
