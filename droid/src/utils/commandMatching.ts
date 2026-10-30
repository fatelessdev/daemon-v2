import { Fzf, type FzfResultItem } from 'fzf';

import {
  compareSlashCommandMenuGroups,
  getSlashCommandMenuGroup,
  matchSlashCommandMenuGroupKeyword,
  isSkillSlashCommand,
  orderSlashCommandsForMenu,
} from '@/commands/slashCommandMenuGroups';
import type {
  SlashCommandMatchResult,
  SlashCommandPresentation,
  SlashCommandToken,
} from '@/commands/types';

interface IndexedCommand {
  command: SlashCommandPresentation;
  index: number;
}

interface CommandMatch {
  command: SlashCommandPresentation;
  originalIndex: number;
  nameResult?: FzfResultItem<IndexedCommand>;
  descriptionResult?: FzfResultItem<IndexedCommand>;
}

interface SlashCommandCompletionSelection {
  input: string;
  cursorPosition: number;
  availableCommands: SlashCommandPresentation[];
  displayedCommands: SlashCommandPresentation[];
  selectedIndex: number;
}

function getCommandName(command: SlashCommandPresentation): string {
  return typeof command.name === 'string' ? command.name : '';
}

function getCommandDescription(command: SlashCommandPresentation): string {
  return typeof command.description === 'string' ? command.description : '';
}

function buildMenuGroupBlockResult(
  commands: SlashCommandPresentation[],
  matchedCommands: SlashCommandPresentation[],
  query: string
): SlashCommandMatchResult {
  const keywordGroup = matchSlashCommandMenuGroupKeyword(query);
  if (!keywordGroup) {
    return { commands: matchedCommands };
  }

  const matchedSet = new Set(matchedCommands);
  const groupCommands = commands.filter(
    (command) =>
      !matchedSet.has(command) &&
      getSlashCommandMenuGroup(command) === keywordGroup
  );
  if (groupCommands.length === 0) {
    return { commands: matchedCommands };
  }

  return {
    commands: [...matchedCommands, ...groupCommands],
    menuGroupBlock: {
      group: keywordGroup,
      startIndex: matchedCommands.length,
    },
  };
}

export function matchCommands(
  commands: SlashCommandPresentation[],
  query: string
): SlashCommandMatchResult {
  if (!query) {
    return { commands: orderSlashCommandsForMenu(commands) };
  }

  const indexedCommands = commands.map((command, index) => ({
    command,
    index,
  }));
  const matchesByIndex = new Map<number, CommandMatch>();

  const nameFzf = new Fzf(indexedCommands, {
    casing: 'case-insensitive',
    selector: ({ command }) => getCommandName(command),
  });
  const descriptionFzf = new Fzf(indexedCommands, {
    casing: 'case-insensitive',
    selector: ({ command }) => getCommandDescription(command),
  });

  const ensureMatch = (indexedCommand: IndexedCommand): CommandMatch => {
    const existing = matchesByIndex.get(indexedCommand.index);
    if (existing) return existing;
    const match: CommandMatch = {
      command: indexedCommand.command,
      originalIndex: indexedCommand.index,
    };
    matchesByIndex.set(indexedCommand.index, match);
    return match;
  };

  for (const result of nameFzf.find(query)) {
    ensureMatch(result.item).nameResult = result;
  }

  for (const result of descriptionFzf.find(query)) {
    ensureMatch(result.item).descriptionResult = result;
  }

  const lowerQuery = query.toLowerCase();

  const getRankBucket = (match: CommandMatch): number => {
    if (!match.nameResult) {
      return 5;
    }

    const name = getCommandName(match.command).toLowerCase();
    if (name === lowerQuery) {
      return 0;
    }

    const isBuiltIn = match.command.suggestionKind === 'internal-menu';
    const isPrefix = name.startsWith(lowerQuery);

    if (isBuiltIn && isPrefix) {
      return 1;
    }

    if (isBuiltIn) {
      return 2;
    }

    if (isPrefix) {
      return 3;
    }

    return 4;
  };

  const getSortScore = (match: CommandMatch): number =>
    (match.nameResult ?? match.descriptionResult)?.score ??
    Number.NEGATIVE_INFINITY;

  const getNameLength = (match: CommandMatch): number =>
    getCommandName(match.command).length;

  const matchedCommands = Array.from(matchesByIndex.values())
    .sort((a, b) => {
      const bucketDelta = getRankBucket(a) - getRankBucket(b);
      if (bucketDelta !== 0) return bucketDelta;

      const groupDelta = compareSlashCommandMenuGroups(a.command, b.command);
      if (groupDelta !== 0) return groupDelta;

      const aName = getCommandName(a.command).toLowerCase();
      const bName = getCommandName(b.command).toLowerCase();
      if (aName.startsWith(lowerQuery) && bName.startsWith(lowerQuery)) {
        const lengthDelta = getNameLength(a) - getNameLength(b);
        if (lengthDelta !== 0) return lengthDelta;
      }

      const scoreDelta = getSortScore(b) - getSortScore(a);
      if (scoreDelta !== 0) return scoreDelta;

      return a.originalIndex - b.originalIndex;
    })
    .map((match) => match.command);

  return buildMenuGroupBlockResult(commands, matchedCommands, query);
}

/** A `/skill` invocation inside a prompt; `end` is exclusive. */
interface SkillToken {
  start: number;
  end: number;
  name: string;
}

const SLASH_TOKEN_PATTERN = /(^|\s)\/([^\s/]+)(?=$|\s)/g;
const LEADING_COMMAND_PATTERN = /^\s*\/([^\s/]+)(?=$|\s)/;

/**
 * Skills that pin state for the whole session, so a prose mention must not
 * invoke them; only a leading `/name` does.
 */
const LEADING_ONLY_SKILL_NAMES: ReadonlySet<string> = new Set(['migrate']);

/**
 * Whether the prompt starts with a command other than a skill; that command
 * owns the rest of the prompt as its arguments. Path-like text such as
 * `/Users/me/a.ts` is not a command.
 */
function startsWithNonSkillCommand(
  text: string,
  skillNamesLowercase: ReadonlySet<string>
): boolean {
  const name = LEADING_COMMAND_PATTERN.exec(text)?.[1];
  return name !== undefined && !skillNamesLowercase.has(name.toLowerCase());
}

/**
 * Finds the slash token the cursor is in. A token at the start of the input
 * may name any command; a later token can only be a skill, so it excludes
 * path-like text.
 */
export function extractSlashCommandToken(
  input: string,
  cursorPosition: number
): SlashCommandToken | null {
  const beforeCursor = input.slice(0, cursorPosition);
  const start = beforeCursor.search(/\S*$/);
  if (start >= cursorPosition || input[start] !== '/') return null;
  const query = beforeCursor.slice(start + 1);
  if (input.slice(0, start).trim() === '') {
    return { start, query, kind: 'command' };
  }
  return query.includes('/') ? null : { start, query, kind: 'skill' };
}

export function getSkillNames(
  commands: readonly SlashCommandPresentation[]
): Set<string> {
  return new Set(
    commands.filter(isSkillSlashCommand).map((c) => c.name.toLowerCase())
  );
}

/**
 * Finds the skill invocations the prompt resolver activates. Every
 * whitespace-bounded `/name` naming a skill counts (a leading-only skill just
 * at the start), unless the prompt starts with a non-skill command, which owns
 * the whole prompt.
 */
export function findSkillTokens(
  text: string,
  skillNamesLowercase: ReadonlySet<string>
): SkillToken[] {
  if (startsWithNonSkillCommand(text, skillNamesLowercase)) return [];
  const tokens: SkillToken[] = [];
  for (const match of text.matchAll(SLASH_TOKEN_PATTERN)) {
    const name = match[2];
    const nameLowercase = name.toLowerCase();
    if (!skillNamesLowercase.has(nameLowercase)) continue;
    const start = match.index + match[1].length;
    if (
      LEADING_ONLY_SKILL_NAMES.has(nameLowercase) &&
      text.slice(0, start).trim() !== ''
    ) {
      continue;
    }
    tokens.push({ start, end: start + name.length + 1, name });
  }
  return tokens;
}

/**
 * Matches the commands a slash token can name: any command at the start of
 * the prompt. Mid-prompt only skills qualify, by name alone so ordinary prose
 * never pops a menu that would capture Enter, and none after a leading
 * non-skill command since it owns the rest of the prompt as arguments.
 */
export function matchSlashCommandToken(
  input: string,
  token: SlashCommandToken,
  commands: SlashCommandPresentation[]
): SlashCommandMatchResult {
  if (token.kind === 'command') {
    return matchCommands(commands, token.query);
  }
  if (startsWithNonSkillCommand(input, getSkillNames(commands))) {
    return { commands: [] };
  }
  const query = token.query.toLowerCase();
  const skills = commands.filter((command) => {
    const name = getCommandName(command).toLowerCase();
    return (
      isSkillSlashCommand(command) &&
      !LEADING_ONLY_SKILL_NAMES.has(name) &&
      name.includes(query)
    );
  });
  return { commands: matchCommands(skills, token.query).commands };
}

/** Replaces the token under the cursor with a completed `/name `. */
export function completeSlashCommandToken(
  input: string,
  token: SlashCommandToken,
  name: string
): { input: string; cursorPosition: number } {
  const tokenEnd = token.start + input.slice(token.start).search(/\s|$/);
  const rest = input.slice(tokenEnd).replace(/^[^\S\n]+/, '');
  const completed = `${input.slice(0, token.start)}/${name} `;
  return { input: completed + rest, cursorPosition: completed.length };
}

export function selectSlashCommandForCompletion({
  input,
  cursorPosition,
  availableCommands,
  displayedCommands,
  selectedIndex,
}: SlashCommandCompletionSelection): SlashCommandPresentation | undefined {
  const token = extractSlashCommandToken(input, cursorPosition);
  if (token === null) {
    return displayedCommands[selectedIndex] ?? displayedCommands[0];
  }

  const currentCommands = matchSlashCommandToken(
    input,
    token,
    availableCommands
  ).commands;
  const displayedCommandsAreCurrent =
    currentCommands.length === displayedCommands.length &&
    currentCommands.every(
      (command, index) => command === displayedCommands[index]
    );

  return (
    currentCommands[displayedCommandsAreCurrent ? selectedIndex : 0] ??
    currentCommands[0]
  );
}
