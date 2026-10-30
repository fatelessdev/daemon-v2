/**
 * High-confidence runtime findings, not a shell security boundary.
 * Unsupported syntax falls through to the existing risk/autonomy gate.
 * Explicit permission rules and custom legacy restrictions are independent.
 */

import { RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS } from '@factory/common/policy';

import {
  dequoteShellWord,
  UNPROVEN_UNQUOTED_CHARS,
  wordHasUnprovenSpelling,
} from '../shell/normalizeExecutableToken';

import type {
  LegacyCommandLists,
  RuntimeSafetyInvocation,
  RuntimeSafeguardContext,
  RuntimeSafeguardDecision,
  RuntimeSafeguardId,
} from './types';

function isDenySafeguardId(
  id: string
): id is keyof typeof RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS {
  return Object.hasOwn(RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS, id);
}

/**
 * Translate retained legacy defaults to runtime fallback configuration.
 * Only recognized deny entries leave the legacy matcher; custom entries stay.
 */
export function compileRuntimeSafeguards(lists: LegacyCommandLists) {
  const denyEntries = new Set(lists.denylist.map((entry) => entry.trim()));
  const enabled = new Set<RuntimeSafeguardId>();
  const claimedDenyEntries = new Set<string>();
  for (const [id, entries] of Object.entries(
    RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS
  )) {
    if (!isDenySafeguardId(id)) continue;
    const present = entries.filter((entry) => denyEntries.has(entry));
    if (present.length === 0) continue;
    enabled.add(id);
    for (const entry of present) claimedDenyEntries.add(entry);
  }
  return { enabled, claimedDenyEntries };
}

const MKFS_PROGRAMS = new Set<string>(
  RUNTIME_SAFEGUARD_DENYLIST_DEFAULTS['filesystem-format']
);
const POWER_COMMANDS = new Set(['reboot', 'halt', 'poweroff']);
const FILESYSTEM_TYPES = new Set(['ext4', 'ext3', 'vfat', 'ntfs']);
// Runtime extraction already rejects word-leading shell comments.
const RUNTIME_UNQUOTED_CHARS = new Set(
  [...UNPROVEN_UNQUOTED_CHARS].filter((char) => char !== '#')
);

function literal(raw: string): string | undefined {
  return wordHasUnprovenSpelling(raw, RUNTIME_UNQUOTED_CHARS)
    ? undefined
    : dequoteShellWord(raw);
}

function protectedTarget(
  raw: string,
  context: RuntimeSafeguardContext,
  homeExpansionIsKnown: boolean
): boolean {
  const home = context.homeDirectory?.replace(/\/+$/, '');
  const knownHome = home?.startsWith('/') ? home : undefined;
  if (knownHome && homeExpansionIsKnown && ['~', '~/', '~/*'].includes(raw)) {
    return true;
  }
  if (raw === '/*') return true;
  if (
    knownHome &&
    raw === `${knownHome}/*` &&
    literal(knownHome) === knownHome
  ) {
    return true;
  }
  const target = literal(raw);
  return (
    target !== undefined &&
    (/^\/+$/.test(target) ||
      (knownHome !== undefined && target.replace(/\/+$/, '') === knownHome))
  );
}

/** Unknown pre-- words can introduce --help; post-- words cannot change modes. */
function hasProtectedTarget(
  rawTargets: readonly string[],
  context: RuntimeSafeguardContext,
  homeExpansionIsKnown: boolean
): boolean {
  let endOfOptions = false;
  let protectedPath = false;
  for (const raw of rawTargets) {
    const word = literal(raw);
    if (!endOfOptions && word === '--') {
      endOfOptions = true;
      continue;
    }
    const protectedWord = protectedTarget(raw, context, homeExpansionIsKnown);
    if (
      !endOfOptions &&
      ((word === undefined && !protectedWord) || word?.startsWith('-'))
    ) {
      return false;
    }
    protectedPath ||= protectedWord;
  }
  return protectedPath;
}

function rmDeletesProtectedTarget(
  { rawArgs, homeExpansionIsKnown }: RuntimeSafetyInvocation,
  context: RuntimeSafeguardContext
): boolean {
  if (!rawArgs) return false;
  let recursive = false;
  let endOfOptions = false;
  const rawTargets: string[] = [];
  for (const raw of rawArgs) {
    const option = literal(raw);
    if (!endOfOptions && option === '--') {
      endOfOptions = true;
    } else if (!endOfOptions && option?.startsWith('-')) {
      // Only GNU rm is known to accept options after operands.
      if (rawTargets.length > 0 && context.platform !== 'linux') return false;
      if (/^-[rRf]+$/.test(option)) {
        recursive ||= /[rR]/.test(option);
      } else if (
        context.platform === 'linux' &&
        ['--recursive', '--force', '--no-preserve-root'].includes(option)
      ) {
        recursive ||= option === '--recursive';
      } else {
        return false;
      }
      continue;
    }
    rawTargets.push(raw);
  }
  return (
    recursive && hasProtectedTarget(rawTargets, context, homeExpansionIsKnown)
  );
}

function isDiskDevice(target: string, platform: string | undefined): boolean {
  if (platform === 'linux') {
    return /^\/dev\/(?:(?:sd|vd|xvd)[a-z]+(?:[1-9][0-9]*)?|nvme[0-9]+n[0-9]+(?:p[1-9][0-9]*)?|mmcblk[0-9]+(?:p[1-9][0-9]*)?)$/.test(
      target
    );
  }
  return (
    platform === 'darwin' && /^\/dev\/r?disk[0-9]+(?:s[0-9]+)*$/.test(target)
  );
}

function ddWritesDisk(
  args: readonly string[],
  platform: string | undefined
): boolean {
  const operands = new Map<string, string>();
  for (const arg of args) {
    const match = /^(if|of|bs|count|seek|skip)=(.+)$/.exec(arg);
    if (!match || operands.has(match[1]!)) return false;
    operands.set(match[1]!, match[2]!);
  }
  for (const key of ['bs', 'count', 'seek', 'skip']) {
    const value = operands.get(key);
    const pattern =
      key === 'bs' || key === 'count'
        ? // GNU dd accepts byte (c), word (w), and block (b) suffixes in
          // addition to the decimal/iec K..Y multiplier forms.
          /^[1-9][0-9]*(?:[cwb]|[KMGTPEZY]i?B?)?$/i
        : /^[0-9]+$/;
    if (value !== undefined && !pattern.test(value)) return false;
  }
  const input = operands.get('if');
  const output = operands.get('of');
  return (
    input !== undefined &&
    input !== '/dev/null' &&
    output !== undefined &&
    isDiskDevice(output, platform)
  );
}

/** Only source-confirmed, supported destructive forms qualify, never guesses. */
export function classifyRuntimeSafeguard(
  invocation: RuntimeSafetyInvocation,
  enabled: ReadonlySet<RuntimeSafeguardId>,
  context: RuntimeSafeguardContext
): RuntimeSafeguardDecision | null {
  const { argv, rawArgs, homeExpansionIsKnown } = invocation;
  if (!rawArgs || argv.length !== rawArgs.length + 1) return null;
  // Arbitrary path-selected programs are not necessarily standard utilities.
  const program = argv[0]!.replace(/^\/(?:usr\/)?s?bin\//, '');
  if (program.includes('/') || program.includes('\\')) return null;
  const posix = context.platform === 'linux' || context.platform === 'darwin';
  if (
    enabled.has('rm-protected-target') &&
    posix &&
    program === 'rm' &&
    rmDeletesProtectedTarget(invocation, context)
  ) {
    return {
      decision: 'ask',
      safeguardId: 'rm-protected-target',
      reason: 'recursive deletion explicitly targets root or home',
    };
  }
  if (posix && (program === 'chmod' || program === 'chown')) {
    const mode = literal(rawArgs[1] ?? '');
    const knownMode =
      mode !== undefined &&
      (program === 'chmod'
        ? mode === '777' || mode === '000'
        : /^(?:[0-9]+|[A-Za-z_][A-Za-z0-9_-]*)(?::(?:[0-9]+|[A-Za-z_][A-Za-z0-9_-]*))?$/.test(
            mode
          ));
    const id = program === 'chmod' ? 'chmod-recursive-mode' : 'chown-recursive';
    if (
      enabled.has(id) &&
      literal(rawArgs[0] ?? '') === '-R' &&
      knownMode &&
      hasProtectedTarget(rawArgs.slice(2), context, homeExpansionIsKnown)
    ) {
      return {
        decision: 'ask',
        safeguardId: id,
        reason:
          'recursive permission or ownership change explicitly targets root or home',
      };
    }
    return null;
  }
  const values = rawArgs.map(literal);
  if (values.some((value) => value === undefined)) return null;
  const args = values.filter((value) => value !== undefined);
  if (
    enabled.has('filesystem-format') &&
    posix &&
    MKFS_PROGRAMS.has(program) &&
    ((args.length === 1 && isDiskDevice(args[0]!, context.platform)) ||
      (program === 'mkfs' &&
        args.length === 3 &&
        args[0] === '-t' &&
        FILESYSTEM_TYPES.has(args[1]!) &&
        isDiskDevice(args[2]!, context.platform)))
  ) {
    return {
      decision: 'ask',
      safeguardId: 'filesystem-format',
      reason: 'formatting a filesystem destroys its contents',
    };
  }
  if (
    enabled.has('system-power') &&
    posix &&
    ((POWER_COMMANDS.has(program) && args.length === 0) ||
      (program === 'shutdown' &&
        args.length === 2 &&
        ['-h', '-r'].includes(args[0]!) &&
        args[1] === 'now'))
  ) {
    return {
      decision: 'ask',
      safeguardId: 'system-power',
      reason: 'the command changes the system power state',
    };
  }
  if (
    enabled.has('init-runlevel') &&
    context.platform === 'linux' &&
    program === 'init' &&
    args.length === 1 &&
    ['0', '6'].includes(args[0]!)
  ) {
    return {
      decision: 'ask',
      safeguardId: 'init-runlevel',
      reason: 'the runlevel halts or reboots the system',
    };
  }
  if (
    (enabled.has('dd-device-write') ||
      (enabled.has('dd-zero-device-write') && args.includes('if=/dev/zero'))) &&
    program === 'dd' &&
    ddWritesDisk(args, context.platform)
  ) {
    return {
      decision: 'ask',
      safeguardId: 'dd-device-write',
      reason: 'dd writes directly to a disk device',
    };
  }
  if (
    enabled.has('windows-format') &&
    context.platform === 'win32' &&
    ((program.toLowerCase() === 'format.com' &&
      args.length === 1 &&
      /^[a-z]:$/i.test(args[0]!)) ||
      (program.toLowerCase() === 'format-volume' &&
        args.length === 2 &&
        args[0]!.toLowerCase() === '-driveletter' &&
        /^[a-z]$/i.test(args[1]!)))
  ) {
    return {
      decision: 'ask',
      safeguardId: 'windows-format',
      reason: 'formatting a volume destroys its contents',
    };
  }
  if (
    enabled.has('powershell-force-delete') &&
    context.platform === 'win32' &&
    program.toLowerCase() === 'remove-item' &&
    args.length === 4 &&
    args[0]!.toLowerCase() === '-literalpath' &&
    args[2]!.toLowerCase() === '-recurse' &&
    args[3]!.toLowerCase() === '-force' &&
    (/^[a-z]:\/$/i.test(args[1]!) || args[1] === context.homeDirectory)
  ) {
    return {
      decision: 'ask',
      safeguardId: 'powershell-force-delete',
      reason: 'recursive PowerShell deletion explicitly targets root or home',
    };
  }
  return null;
}
