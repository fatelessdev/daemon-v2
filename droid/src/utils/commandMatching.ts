import { Fzf, type FzfResultItem } from 'fzf';

import {
  LEADING_ONLY_SKILL_NAMES,
  startsWithNonSkillCommand,
} from '@factory/utils/skills';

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

let whitespaceCodeUnits: Uint8Array | undefined;

/**
 * Flags the UTF-16 code units JavaScript's `\s` matches, derived from the
 * regex itself so the backward scan agrees with the `\s` patterns in this
 * module. Built on the first lookup so importing the module does no work at
 * startup. Each 4,096-unit chunk is scanned separately so the regex engine's
 * last-input static holds at most one chunk.
 */
function getWhitespaceCodeUnits(): Uint8Array {
  if (whitespaceCodeUnits) return whitespaceCodeUnits;
  const table = new Uint8Array(0x10000);
  const codes: number[] = new Array(0x1000);
  for (let base = 0; base < 0x10000; base += 0x1000) {
    for (let i = 0; i < 0x1000; i++) codes[i] = base + i;
    for (const match of String.fromCharCode(...codes).matchAll(/\s/g)) {
      table[base + match.index] = 1;
    }
  }
  whitespaceCodeUnits = table;
  return table;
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
  const whitespace = getWhitespaceCodeUnits();
  // A backward scan, not search(/\S*$/): that unanchored search retries from
  // every offset of a whitespace-free run, so a long run followed by
  // whitespace before the cursor costs time quadratic in its length.
  let start = beforeCursor.length;
  while (start > 0 && whitespace[beforeCursor.charCodeAt(start - 1)] === 0) {
    start--;
  }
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
