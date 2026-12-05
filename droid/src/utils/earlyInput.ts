import { assertNever } from '@factory/utils/errors';

import type {
  EarlyInputHandoff,
  EarlyInputOwner,
  EarlyInputParserTransfer,
  StartupInput,
} from '@/components/types';
import { setTerminalFocusState } from '@/contexts/terminalFocusState';
import {
  KeyEventKind,
  NamedKey,
  TerminalInputOutputKind,
  TextEditingIntent,
} from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import {
  createTerminalInputDecoder,
  createTerminalInputDriver,
} from '@/keyboard/terminalInputDecoder';
import { resolveTextEditingIntent } from '@/keyboard/textEditingIntents';
import type { KeyEvent, NamedKeyEvent } from '@/keyboard/types';
import { processTerminalClipboardPacket } from '@/utils/terminalClipboardProtocol';
import {
  applyEnterNewline,
  applyTextEditingIntent,
  normalizePasteText,
} from '@/utils/textEditing';
import type { TextEditResult } from '@/utils/types';

let activeEarlyInputOwner: EarlyInputOwner | null = null;
let activeShellHandoffUnregister: (() => void) | null = null;

/**
 * Registers the one process-global owner of startup input and returns a stale-
 * safe unregister callback. This module owns transfer state only; it never
 * mounts or activates the early renderer.
 */
export function registerEarlyInputOwner(owner: EarlyInputOwner): () => void {
  activeEarlyInputOwner = owner;
  return () => {
    if (activeEarlyInputOwner === owner) {
      activeEarlyInputOwner = null;
    }
  };
}

export function registerEarlyInputHandoffUnregister(
  unregister: () => void
): () => void {
  activeShellHandoffUnregister = unregister;
  return () => {
    if (activeShellHandoffUnregister === unregister) {
      activeShellHandoffUnregister = null;
    }
  };
}

/** End startup stdin ownership, deadlines included, without activating the app input stack. */
export function detachEarlyInputShellForProcessHandoff(): void {
  activeEarlyInputOwner?.stop();
  activeEarlyInputOwner = null;
}

/**
 * Transfers the startup decoder and its declined keys to the full app input
 * owner. Without a startup owner there is nothing to hand over: the provider
 * may already be decoding reads with its own decoder.
 */
export function claimEarlyInputHandoff(): EarlyInputParserTransfer | undefined {
  activeShellHandoffUnregister?.();
  activeShellHandoffUnregister = null;

  const owner = activeEarlyInputOwner;
  if (!owner) return undefined;

  owner.detach();
  activeEarlyInputOwner = null;
  owner.onClaim();
  const transfer = owner.claimParserTransfer();
  owner.commitBootInput();
  return transfer;
}

/** Drop the shell's own stdin listener; reads reach it through `forwardEarlyInputRead` until the claim. */
export function detachEarlyInputShellListener(): void {
  activeEarlyInputOwner?.detach();
}

/** Route a raw read to the unclaimed startup owner, if one exists. */
export function forwardEarlyInputRead(data: Buffer | string): boolean {
  const owner = activeEarlyInputOwner;
  if (!owner) return false;
  owner.feed(data);
  return true;
}

const ENTER_CR = 0x0d;
const ENTER_LF = 0x0a;
const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const PASTE_MODE_PREFIX = Buffer.from('\u001b[200~');
const PASTE_MODE_SUFFIX = Buffer.from('\u001b[201~');
const PLAIN = { ctrl: false, shift: false, altFamily: false } as const;

function isCsiFinalByte(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

function isCsiParameterOrIntermediateByte(code: number): boolean {
  return code >= 0x20 && code <= 0x3f;
}

const OSC = 0x5d;
const CSI = 0x5b;
const CSI_PRIVATE_MARKER = 0x3f;
const STRING_INTRODUCERS = new Set([OSC, 0x50, 0x58, 0x5e, 0x5f]);

/**
 * Length of the terminal response starting at `start`: `0` when the bytes
 * there are not one, `-1` when one has begun but not ended. A terminal
 * answers a query (device attributes, Kitty flags, DECRQSS, OSC colors) with
 * a control string or a CSI carrying the `?` private marker, and no keyboard
 * produces either, so the replies need no registry of the probes that asked.
 */
function terminalResponseLength(data: Buffer, start: number): number {
  if (data[start] !== ESC) return 0;
  const introducer = data[start + 1];
  if (introducer !== undefined && STRING_INTRODUCERS.has(introducer)) {
    for (let index = start + 2; index < data.length; index += 1) {
      if (introducer === OSC && data[index] === BEL) return index - start + 1;
      if (data[index] === ESC && data[index + 1] === BACKSLASH) {
        return index - start + 2;
      }
    }
    return -1;
  }
  if (introducer === CSI && data[start + 2] === CSI_PRIVATE_MARKER) {
    let index = start + 3;
    while (
      index < data.length &&
      isCsiParameterOrIntermediateByte(data[index]!)
    ) {
      index += 1;
    }
    if (index === data.length) return -1;
    return isCsiFinalByte(data[index]!) ? index - start + 1 : 0;
  }
  return 0;
}

/**
 * The keystrokes in a captured stdin buffer: every complete terminal
 * response is dropped and a response still arriving is kept whole. A capture
 * replayed to a later stdin owner must not carry the replies the probes
 * already consumed, or an Escape lands on whichever prompt reads next.
 */
export function stripTerminalResponses(data: Buffer): Buffer {
  const kept: Buffer[] = [];
  let runStart = 0;
  let index = 0;
  while (index < data.length) {
    const length = terminalResponseLength(data, index);
    if (length === -1) break;
    if (length === 0) {
      index += 1;
      continue;
    }
    kept.push(data.subarray(runStart, index));
    index += length;
    runStart = index;
  }
  if (runStart === 0) return data;
  kept.push(data.subarray(runStart));
  return Buffer.concat(kept);
}

function insertDraftText(handoff: EarlyInputHandoff, text: string): boolean {
  if (text.length === 0) return false;
  handoff.draft =
    handoff.draft.slice(0, handoff.cursor) +
    text +
    handoff.draft.slice(handoff.cursor);
  handoff.cursor += text.length;
  return true;
}

function setDraft(handoff: EarlyInputHandoff, result: TextEditResult): boolean {
  const changed =
    result.value !== handoff.draft || result.cursorOffset !== handoff.cursor;
  handoff.draft = result.value;
  handoff.cursor = result.cursorOffset;
  return changed;
}

function editDraft(
  handoff: EarlyInputHandoff,
  intent: TextEditingIntent
): boolean {
  return setDraft(
    handoff,
    applyTextEditingIntent(handoff.draft, handoff.cursor, intent)
  );
}

function applyOrdinaryEnter(handoff: EarlyInputHandoff): boolean {
  if (handoff.pendingSubmission !== undefined) {
    if (handoff.draft.length === 0) return false;
    return insertDraftText(handoff, '\n');
  }
  if (!handoff.draft.trim()) return false;

  handoff.pendingSubmission = handoff.draft;
  handoff.draft = '';
  handoff.cursor = 0;
  return true;
}

/**
 * The composer's rule for the plain arrows the shared intent table leaves to
 * each surface: one character, except a Left on an empty draft, which the app
 * may turn into pane navigation, so startup declines it.
 */
function plainArrowIntent(
  handoff: EarlyInputHandoff,
  event: NamedKeyEvent
): TextEditingIntent | undefined {
  if (isKey(event, NamedKey.RightArrow, PLAIN)) {
    return TextEditingIntent.MoveCharRight;
  }
  if (isKey(event, NamedKey.LeftArrow, PLAIN) && handoff.draft.length > 0) {
    return TextEditingIntent.MoveCharLeft;
  }
  return undefined;
}

/**
 * Applies one key to the startup draft: whether the draft changed, or
 * `undefined` when startup declines the key and the app must see it instead.
 * Editing keys resolve through the composer's intent table, so a key edits
 * the same draft whether it lands before or after the claim; a key neither
 * that table nor the arrow rule names (Tab, Escape, Up) is the app's.
 */
function applyStartupKey(
  handoff: EarlyInputHandoff,
  event: KeyEvent
): boolean | undefined {
  switch (event.kind) {
    case KeyEventKind.Paste:
      return insertDraftText(handoff, normalizePasteText(event.text));
    case KeyEventKind.Character: {
      const text = plainChar(event);
      if (text !== undefined) return insertDraftText(handoff, text);
      const intent = event.modifiers.ctrl
        ? resolveTextEditingIntent(event)
        : undefined;
      return intent === undefined ? undefined : editDraft(handoff, intent);
    }
    case KeyEventKind.Named: {
      const newline = applyEnterNewline(handoff.draft, handoff.cursor, event);
      if (newline) return setDraft(handoff, newline);
      if (isKey(event, NamedKey.Return)) return applyOrdinaryEnter(handoff);
      const intent =
        resolveTextEditingIntent(event) ?? plainArrowIntent(handoff, event);
      return intent === undefined ? undefined : editDraft(handoff, intent);
    }
    case KeyEventKind.Mouse:
      return undefined;
    default:
      return assertNever(event);
  }
}

/**
 * A multiline read without paste markers: a paste that raced the
 * bracketed-paste enable, or came from a terminal that ignores DECSET 2004.
 * Content after the first line break makes it a paste, not Enter submits.
 */
function isUnmarkedMultilinePaste(data: Buffer): boolean {
  if (data.includes(PASTE_MODE_PREFIX) || data.includes(PASTE_MODE_SUFFIX)) {
    return false;
  }
  let firstLineBreak = -1;
  let lineBreakCount = 0;
  for (let index = 0; index < data.length; index += 1) {
    const code = data[index];
    if (code === ENTER_CR) {
      if (firstLineBreak === -1) firstLineBreak = index;
      lineBreakCount += 1;
      if (data[index + 1] === ENTER_LF) index += 1;
    } else if (code === ENTER_LF) {
      if (firstLineBreak === -1) firstLineBreak = index;
      lineBreakCount += 1;
    }
  }
  const trailingCode = data[data.length - 1];
  return (
    firstLineBreak > 0 &&
    lineBreakCount >= 2 &&
    (trailingCode === ENTER_CR || trailingCode === ENTER_LF)
  );
}

/**
 * The startup owner of stdin: its own decoder, the draft it edits, and the
 * keys it declined, which wait in order for the app to claim them. The
 * handoff object is replaced, never mutated, when a step changes it, so a
 * snapshot reader can tell a changed draft by identity.
 */
export function createStartupInput(
  initial: EarlyInputHandoff,
  onChange: () => void
): StartupInput {
  const decoder = createTerminalInputDecoder();
  const declined: KeyEvent[] = [];
  let handoff = initial;
  let skipLineFeed = false;

  const applyKeys = (events: readonly KeyEvent[], read: Uint8Array): void => {
    const next = { ...handoff };
    let changed = false;
    // Adjacent typed characters insert as one run: one copy of the draft per
    // run, not per character.
    let typed = '';
    const insertTyped = (): void => {
      changed = insertDraftText(next, typed) || changed;
      typed = '';
    };
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!;
      const text = declined.length === 0 ? plainChar(event) : undefined;
      if (text !== undefined) {
        typed += text;
        continue;
      }
      insertTyped();
      const applied =
        declined.length === 0 ? applyStartupKey(next, event) : undefined;
      if (applied === undefined) {
        declined.push(event);
        continue;
      }
      changed = applied || changed;
      if (!isKey(event, NamedKey.Return)) continue;
      // A terminal that sends CR LF for Enter: the LF completes the Return
      // it follows, in this read or the next (`skipLineFeed`).
      const following = events[index + 1];
      if (following && isKey(following, NamedKey.LineFeed, PLAIN)) index += 1;
      else if (index === events.length - 1 && read.at(-1) === ENTER_CR) {
        skipLineFeed = true;
      }
    }
    insertTyped();
    if (!changed) return;
    handoff = next;
    onChange();
  };

  let colorSchemeReported = false;
  const driver = createTerminalInputDriver(decoder, (step, read) => {
    const keys: KeyEvent[] = [];
    for (const output of step.outputs) {
      switch (output.kind) {
        case TerminalInputOutputKind.Key:
          keys.push(output.event);
          break;
        case TerminalInputOutputKind.Focus:
          // The full provider enables focus reporting before it claims this
          // owner, and the terminal answers at once; the shared focus state
          // keeps that transition without holding typing behind it.
          setTerminalFocusState(output.focused);
          break;
        case TerminalInputOutputKind.Clipboard:
          processTerminalClipboardPacket(output.packet);
          break;
        case TerminalInputOutputKind.ColorScheme:
          colorSchemeReported = true;
          break;
        case TerminalInputOutputKind.BackgroundColor:
          // The theme follows the terminal only once the app owns input.
          break;
        default:
          assertNever(output);
      }
    }
    applyKeys(keys, read);
  });

  return {
    get handoff() {
      return handoff;
    },
    feed: (chunk) => {
      const read =
        skipLineFeed && chunk[0] === ENTER_LF ? chunk.subarray(1) : chunk;
      skipLineFeed = false;
      if (!isUnmarkedMultilinePaste(read)) {
        driver.feed(read);
        return;
      }
      // A hold left by the previous read (a split character, an ESC, a
      // backslash) completes from the paste's first bytes; every byte after
      // that is pasted text, so no line break in it submits.
      let start = 0;
      while (!decoder.idle && start < read.length) {
        driver.feed(read.subarray(start, start + 1));
        start += 1;
      }
      if (skipLineFeed && read[start] === ENTER_LF) start += 1;
      const text = read.subarray(start);
      if (text.length === 0) return;
      skipLineFeed = false;
      applyKeys(
        [{ kind: KeyEventKind.Paste, text: text.toString('utf8') }],
        text
      );
    },
    claim: () => {
      driver.pause();
      const transfer = {
        decoder,
        declined: [...declined],
        skipLineFeed,
        colorSchemeReported,
      };
      declined.length = 0;
      skipLineFeed = false;
      colorSchemeReported = false;
      return transfer;
    },
    dispose: driver.pause,
  };
}
