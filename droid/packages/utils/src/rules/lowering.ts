/**
 * Shell-command lowering for the rules engine: turns one raw command string
 * into per-segment argv vectors plus a proof bit saying whether the lowering
 * is trustworthy enough to base an `allow` decision on.
 *
 * `proven` is an under-approximation, not a guarantee: it means the
 * conservative tokenizer (the same primitives the legacy matchers use)
 * modeled every construct it recognized, and every construct it cannot model
 * withholds proof — expansions, substitutions, redirects, globs, function
 * definitions, quote-shearing backslashes, escaped newlines, environment
 * assignments, and command wrappers. It does not re-implement bash.
 *
 * The {@link ShellLowering} interface keeps the evaluator parser-agnostic.
 * The contract is asymmetric by design: `allow` rules only ever match
 * segments of a *proven* lowering, while `ask`/`block` rules also match
 * best-effort invocation argvs. Runtime safeguards have a separate, narrower
 * invocation view: uncertainty must not manufacture a finding. Proof gates
 * native allow rules and the mirrored default-allowlist entries. The one allow
 * path outside it is `customAllowLegacy` (user-authored allowlist entries beyond
 * the defaults), which keeps exact legacy string semantics by design.
 */

import {
  extractCommandSegments,
  findCommandWordIndex,
  hasCommandSubstitution,
  hasUnprovenCommandPrefix,
  segmentDefinesShellFunction,
  tokenizeRespectingQuotes,
} from '../shell/commandExtraction';
import { stripShellWrapper } from '../shell/commandParsing';
import { extractExecutableInvocationsWithContext } from '../shell/extractExecutableInvocations';
import {
  dequoteShellWord,
  normalizeExecutableToken,
  resolveExecutableToken,
  wordHasUnprovenSpelling,
} from '../shell/normalizeExecutableToken';
import { splitCommands } from '../shell/splitCommands';

import type {
  LoweredCommand,
  LoweredInvocation,
  LoweredSegment,
  ShellLowering,
} from './types';

/**
 * Whether the command contains a newline the shell would treat as syntax.
 * A backslash-escaped newline counts too: bash splices the line continuation
 * out before tokenizing, the tokenizer here does not, so proof would rest on
 * tokens the shell never sees (`--out\<newline>put=` is `--output=` to bash).
 */
function hasUnquotedNewline(command: string): boolean {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === '\\' && !inSingle) {
      if (command[i + 1] === '\n' || command[i + 1] === '\r') return true;
      i++;
      continue;
    }
    if (char === "'" && !inDouble) inSingle = !inSingle;
    else if (char === '"' && !inSingle) inDouble = !inDouble;
    else if (char === '\n' && !inSingle && !inDouble) return true;
  }
  return false;
}

const POWERSHELL_EXECUTABLES = new Set([
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);

/** Emission cap per PowerShell invocation so payloads stay bounded. */
const MAX_POWERSHELL_PAYLOAD_ARGVS = 16;

function isFlagToken(word: string): boolean {
  return word.length > 1 && word.startsWith('-');
}

/**
 * Best-effort argvs of what a PowerShell invocation would run: the
 * `-Command`/`-c` script body when present, otherwise the bare words after
 * the executable (PowerShell's default parameter). `-EncodedCommand` stays
 * opaque. Statements are split on separators, and each statement also emits
 * its non-flag suffixes so a cmdlet stays visible behind value-taking host
 * flags (`-ExecutionPolicy Bypass Remove-Item ...`).
 *
 * Deliberately generous, the opposite of a proof: this feeds only ask/block
 * matching, where over-emission can at worst add a prompt. `proven` never
 * consults it, so it cannot widen `allow`.
 */
function extractPowerShellPayloadArgvs(argv: readonly string[]): string[][] {
  if (argv.length < 2) return [];
  if (
    !POWERSHELL_EXECUTABLES.has(
      normalizeExecutableToken(argv[0]!).toLowerCase()
    )
  ) {
    return [];
  }

  let payloadWords = argv.slice(1);
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]!.toLowerCase();
    if (flag === '-encodedcommand' || flag === '-e' || flag === '-ec') {
      return [];
    }
    if (flag === '-command' || flag === '-c') {
      payloadWords = argv.slice(i + 1);
      break;
    }
  }
  if (payloadWords.length === 0) return [];

  // `&&`/`||` (PowerShell 7) collapse into the same statement boundary as
  // `;`, `|`, newlines, and `&`.
  const statements = payloadWords
    .join(' ')
    .replace(/&&|\|\|/g, ';')
    .split(/[;|\n&]/);

  const argvs: string[][] = [];
  for (const statement of statements) {
    const words = tokenizeRespectingQuotes(statement.trim()).filter(
      (word) => dequoteShellWord(word).length > 0
    );
    for (let start = 0; start < words.length; start++) {
      const executable = dequoteShellWord(words[start]!);
      if (isFlagToken(executable)) continue;
      const payload = words.slice(start);
      payload[0] = executable;
      argvs.push(payload);
      if (argvs.length >= MAX_POWERSHELL_PAYLOAD_ARGVS) return argvs;
    }
  }
  return argvs;
}

/**
 * Resolve tokenized words into an argv: `argv[0]` is the bare executable name
 * (path/quotes stripped, command prefixes like sudo/env skipped), the rest
 * retain their quoting. Empty when no command word exists.
 */
function rawArgvFromWords(words: string[]): string[] {
  const cmdIndex = findCommandWordIndex(words);
  if (cmdIndex === -1) return [];

  const executable = resolveExecutableToken(words[cmdIndex]!);
  if (!executable) return [];

  return [executable, ...words.slice(cmdIndex + 1)];
}

function lowerInvocation(rawArgv: string[]): LoweredInvocation {
  return {
    argv: rawArgv.map((word, index) =>
      index === 0 ? word : dequoteShellWord(word)
    ),
    rawArgs: rawArgv.slice(1),
  };
}

/** Preserve raw spelling when relating proof-bearing segments to invocations. */
export function invocationKey({ argv, rawArgs }: LoweredInvocation): string {
  // A literal and an active expansion can have the same cooked argv.
  return JSON.stringify([argv, rawArgs]);
}

/**
 * Hand-written lowering built on the legacy shell primitives. Its segment
 * proof is strictly more conservative than the legacy allowlist (which, for
 * example, accepts redirects on anchor segments).
 */
export class HandWrittenLowering implements ShellLowering {
  public readonly kind = 'hand-written' as const;

  public lower(command: string): LoweredCommand {
    // Segments describe the wrapper payload (`bash -c "git status"` lowers to
    // `git status`), matching the legacy gate (which strips before every
    // check); otherwise argv would say `bash` while `normalized` says
    // `git status`. The original command still feeds the invocation extractor
    // below, so the wrapper itself stays visible to ask/block rules.
    const source = stripShellWrapper(command);

    const segments: LoweredSegment[] = extractCommandSegments(source).map(
      (segment) => {
        const words = tokenizeRespectingQuotes(segment.raw);
        return {
          raw: segment.raw,
          ...lowerInvocation(rawArgvFromWords(words)),
          normalized: segment.normalized,
          proven:
            !segmentDefinesShellFunction(segment.raw) &&
            !hasUnprovenCommandPrefix(words) &&
            words.every((word) => !wordHasUnprovenSpelling(word)),
        };
      }
    );

    const proven =
      !hasCommandSubstitution(source) &&
      !hasUnquotedNewline(source) &&
      segments.length > 0 &&
      segments.every((segment) => segment.proven);

    // Per-segment argvs plus the recursive extractor's invocations (wrapper
    // payloads, substitution bodies).
    const invocationArgvs = new Map<string, LoweredInvocation>();
    for (const segment of segments) {
      if (segment.argv.length > 0) {
        invocationArgvs.set(invocationKey(segment), segment);
      }
    }
    const extractedInvocations = extractExecutableInvocationsWithContext(
      command,
      {
        dequoteArguments: false,
        preserveExecutablePath: true,
        respectHeredocs: true,
      }
    ).invocations;
    for (const invocation of extractedInvocations) {
      const lowered = lowerInvocation(invocation.argv);
      if (invocation.hasUnprovenArgs) lowered.rawArgs = undefined;
      invocationArgvs.set(invocationKey(lowered), lowered);
    }

    // Surface PowerShell payloads too. Queue-processed so a nested
    // `pwsh -c "powershell ..."` unwraps one level per pass; the map doubles
    // as the visited set.
    const queue = [...invocationArgvs.values()];
    for (let index = 0; index < queue.length; index++) {
      const invocation = queue[index]!;
      for (const payload of extractPowerShellPayloadArgvs(invocation.argv)) {
        const lowered = lowerInvocation(payload);
        if (
          invocation.rawArgs === undefined ||
          invocation.rawArgs.some((word) => wordHasUnprovenSpelling(word))
        ) {
          lowered.rawArgs = undefined;
        }
        const key = invocationKey(lowered);
        if (!invocationArgvs.has(key)) {
          invocationArgvs.set(key, lowered);
          queue.push(lowered);
        }
      }
    }

    const singleRuntimeCommand = splitCommands(command).length === 1;
    const runtimeInvocations = extractExecutableInvocationsWithContext(
      command,
      {
        dequoteArguments: false,
        preserveExecutablePath: true,
        runtimeOnly: true,
      }
    ).invocations.map(({ argv, hasUnprovenArgs }) => ({
      ...lowerInvocation(argv),
      homeExpansionIsKnown: singleRuntimeCommand && !hasUnprovenArgs,
    }));

    return {
      segments,
      proven,
      invocations: [...invocationArgvs.values()],
      runtimeInvocations,
    };
  }
}
