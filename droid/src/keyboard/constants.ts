import { AltModifier } from '@/keyboard/enums';
import type { KeyModifiers } from '@/keyboard/types';

export const KEYBOARD_INTERACTION_PROFILE_VERSION = '2026-04-15';

export const NO_MODIFIERS: KeyModifiers = Object.freeze({
  ctrl: false,
  shift: false,
  alt: AltModifier.None,
});

/** A lone ESC waits this long for the rest of a sequence before it is Escape. */
export const LONE_ESCAPE_TIMEOUT_MS = 400;
/** A run of two or more ESCs flushes this long after its first ESC arrived. */
export const ESCAPE_RUN_TIMEOUT_MS = 150;
// Default tmux delivers ESC ESC, then the third ESC hundreds of ms later. This
// transport grace is independent from chat-layer repeated-key timing.
export const ESCAPE_RUN_GRACE_MS = 650;
/** ESCs arriving inside the grace window are held at most this long. */
export const ESCAPE_RUN_GRACE_FLUSH_MS = 20;
/** An incomplete CSI closes this long after the last byte that extended it. */
export const CSI_TIMEOUT_MS = 250;
