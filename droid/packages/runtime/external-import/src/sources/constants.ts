import { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

import type { SourceReadPolicy } from './types';

/**
 * JSON object from source to root folder (or list of folders) that replaces
 * every real root in tests and development builds, so that no test can read
 * a real home folder. Release builds never pass it to the library.
 */
export const TEST_ROOTS_ENV_VAR = 'FACTORY_EXTERNAL_IMPORT_TEST_ROOTS';

/**
 * Milliseconds the default host waits after writing each session of a run,
 * so that end-to-end tests can act while a run is in progress. Release
 * builds ignore it, like {@link TEST_ROOTS_ENV_VAR}.
 */
export const TEST_ITEM_DELAY_ENV_VAR =
  'FACTORY_EXTERNAL_IMPORT_TEST_ITEM_DELAY_MS';

/**
 * How long one root folder may take to resolve before it counts as timed
 * out, well within a source's discovery deadline, so that a root on a
 * stalled mount leaves the others readable.
 */
export const ROOT_PROBE_TIMEOUT_MS = 10_000;

// Folders that hold a login shell's environment, credentials included: not
// listed, opened, measured or copied, at any depth and in any letter case.
const SHELL_ENVIRONMENT_FOLDERS =
  /(^|\/)(shell-snapshots|session-env|shell_snapshots)(\/|$)/i;
const DOTENV_FILE = /(^|\/)\.env(\.[^/]*)?$/i;

/** Paths below a Claude Code root that are never touched. */
const CLAUDE_CODE_NEVER_OPEN: readonly RegExp[] = [
  SHELL_ENVIRONMENT_FOLDERS,
  DOTENV_FILE,
  /^\.credentials\.json$/i,
  /^\.session_ingress_token$/i,
  /^hfi-auth\.json$/i,
  /^remote-settings\.json$/i,
  /^managed-settings\.json$/i,
  /^history\.jsonl$/i,
  /^(daemon|paste-cache|jobs|debug|file-history|uploads)(\/|$)/i,
  // Only `sessions/<digits>.json` may be named; the key files beside them hold a secret.
  /^sessions\/(?!\d+\.json$)[^/]+$/i,
  /^projects\/[^/]+\/[^/]+\/tool-results(\/|$)/i,
  /^projects\/[^/]+\/[^/]+\/(custom-title\.json|ccr-tip\.json|precompact\.json|sent-prefix\.json|resume-head\.jsonl)$/i,
  /^git-worktrees\.json$/i,
];

/** Paths below a Codex home that are never touched. */
const CODEX_NEVER_OPEN: readonly RegExp[] = [
  SHELL_ENVIRONMENT_FOLDERS,
  DOTENV_FILE,
  /^auth\.json$/i,
  /^\.credentials\.json$/i,
  /^history\.jsonl$/i,
  /\.sqlite(-[a-z]+)?$/i,
  /\.lock$/i,
  /^(secrets|\.tmp|cache|caches|proxy|\.sandbox-secrets|log|memories[^/]*)(\/|$)/i,
  /^cloud-config-bundle-cache\.json$/i,
  /^managed-config-[^/]*\.json$/i,
];

/** Paths below a Cursor data or config folder that are never touched. */
const CURSOR_NEVER_OPEN: readonly RegExp[] = [
  SHELL_ENVIRONMENT_FOLDERS,
  DOTENV_FILE,
  /(^|\/)state\.vscdb[^/]*$/i,
  /(^|\/)store\.db[^/]*$/i,
  /^auth\.json$/i,
  /^sdk\/auth\.json$/i,
  /^projects\/[^/]+\/(mcp-auth|mcp-approvals|mcp-disabled)\.json$/i,
  // The names of server folders may be listed; nothing below them is opened.
  /^projects\/[^/]+\/mcps\/[^/]+\/.+/i,
  /(^|\/)(prompt_history|pasted_text)\.json$/i,
  /^(ai-tracking|managed|skills-cursor|plugins\/cache)(\/|$)/i,
  /^policy\.json$/i,
  /(^|\/)private-inference\.toml$/i,
];

const UUID =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/**
 * What the session readers may open. Setup readers add their own entries;
 * the never-open lists hold for both.
 */
export const SOURCE_READ_POLICIES: Readonly<
  Record<ExternalImportSource, SourceReadPolicy>
> = {
  [ExternalImportSource.ClaudeCode]: {
    allowFiles: [
      new RegExp(`^projects/[^/]+/${UUID}\\.jsonl$`),
      /^sessions\/\d+\.json$/,
      // Claude Desktop's session manifests, below the Desktop data folder.
      /^claude-code-sessions\/[^/]+\/[^/]+\/local_[^/]+\.json$/,
    ],
    neverOpen: CLAUDE_CODE_NEVER_OPEN,
  },
  [ExternalImportSource.Codex]: {
    allowFiles: [
      /^sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl(\.zst)?$/,
      /^archived_sessions\/rollout-[^/]+\.jsonl(\.zst)?$/,
      /^session_index\.jsonl$/,
      /^external_agent_session_imports\.json$/,
    ],
    neverOpen: CODEX_NEVER_OPEN,
  },
  [ExternalImportSource.Cursor]: {
    allowFiles: [
      /^projects\/[^/]+\/agent-transcripts\/[^/]+\.jsonl$/,
      /^projects\/[^/]+\/agent-transcripts\/[^/]+\/[^/]+\.jsonl$/,
      /^projects\/[^/]+\/agent-transcripts\/[^/]+\/subagents\/[^/]+\.jsonl$/,
      /^projects\/[^/]+\/\.workspace-trusted$/,
      /^chats\/[^/]+\/[^/]+\/meta\.json$/,
      /^chats\/[^/]+\/meta\.json$/,
    ],
    neverOpen: CURSOR_NEVER_OPEN,
  },
};
