import {
  SessionTreeFilterMode,
  SessionTreeNodeKind,
} from '@/services/session-tree/enums';
import type { KindBasedSessionTreeFilterMode } from '@/services/session-tree/types';

/** Max characters in a node's one-line preview. */
export const SESSION_TREE_PREVIEW_LENGTH = 80;

/** Max characters in a tool call args preview. */
export const SESSION_TREE_TOOL_ARGS_PREVIEW_LENGTH = 48;

/** Max characters in a user-assigned row label; longer labels end in an ellipsis. */
export const SESSION_TREE_LABEL_MAX_LENGTH = 32;

/**
 * The `f` key cycles the kind-based filter modes in this order (pi's order).
 * Labeled-only is reached with `l` alone, so the cycle never stops on an
 * empty view in a session with no labels.
 */
export const SESSION_TREE_FILTER_MODE_CYCLE: readonly SessionTreeFilterMode[] =
  [
    SessionTreeFilterMode.NoTools,
    SessionTreeFilterMode.UserOnly,
    SessionTreeFilterMode.All,
  ];

/** Node kinds rendered in each kind-based filter mode. */
export const SESSION_TREE_VISIBLE_KINDS: Readonly<
  Record<KindBasedSessionTreeFilterMode, ReadonlySet<SessionTreeNodeKind>>
> = {
  [SessionTreeFilterMode.NoTools]: new Set([
    SessionTreeNodeKind.UserPrompt,
    SessionTreeNodeKind.AssistantText,
    SessionTreeNodeKind.Compaction,
  ]),
  [SessionTreeFilterMode.UserOnly]: new Set([SessionTreeNodeKind.UserPrompt]),
  [SessionTreeFilterMode.All]: new Set([
    SessionTreeNodeKind.UserPrompt,
    SessionTreeNodeKind.AssistantText,
    SessionTreeNodeKind.ToolActivity,
    SessionTreeNodeKind.Compaction,
  ]),
};

/** Tool input keys probed (in order) for a representative args preview. */
export const SESSION_TREE_TOOL_PREVIEW_KEYS: readonly string[] = [
  'command',
  'file_path',
  'path',
  'pattern',
  'url',
  'prompt',
  'description',
];
