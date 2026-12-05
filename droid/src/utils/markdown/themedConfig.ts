import { getSessionService } from '@/services/SessionService';
import { SharedFolderStateKind } from '@/services/space-sync/enums';
import { isReadableSharedFolder } from '@/services/space-sync/guidance';
import { getSpaceLayout } from '@/services/space-sync/layout';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { defaultMarkdownConfig } from '@/utils/markdown/constants';
import type { MarkdownConfig } from '@/utils/markdown/types';
import { getThemedSyntaxConfig } from '@/utils/syntaxHighlighter/highlight';

const MISSING_DOCS_ROOT_TTL_MS = 5_000;

let docsRootCache:
  | { key: string; docsRoot: string | undefined; at: number }
  | undefined;

/**
 * The current session's shared folder on this machine. Finding a local
 * folder reads the disk, so a found folder is looked up again only when the
 * session or its tags change; a Prem space's id is written to the tags. A
 * local folder can appear without either changing, so a missing one is
 * looked up again after a few seconds.
 */
export function getCurrentDocsRoot(): string | undefined {
  const sessionService = getSessionService();
  const sessionId = sessionService.getCurrentSessionId();
  if (!sessionId) return undefined;
  const tags = sessionService.getCurrentSessionTags();
  const key = `${sessionId}\n${JSON.stringify(tags ?? [])}`;
  const now = Date.now();
  if (
    docsRootCache?.key !== key ||
    (docsRootCache.docsRoot === undefined &&
      now - docsRootCache.at >= MISSING_DOCS_ROOT_TTL_MS)
  ) {
    const folder = getSpaceSyncService().describeSharedFolder(sessionId, tags);
    docsRootCache = {
      key,
      at: now,
      docsRoot: !isReadableSharedFolder(folder)
        ? undefined
        : folder.kind === SharedFolderStateKind.Local
          ? folder.path
          : getSpaceLayout(folder.spaceId).docsDir,
    };
  }
  return docsRootCache.docsRoot;
}

/**
 * Get markdown config with terminal theme applied to syntax highlighting.
 * Pulls per-theme markdown colors from ThemeEngine.
 */
export function getThemedMarkdownConfig(): MarkdownConfig {
  const themeMarkdown = getThemeEngine().getMarkdownColors();
  const docsRoot = getCurrentDocsRoot();
  return {
    ...defaultMarkdownConfig,
    colors: { ...defaultMarkdownConfig.colors, ...themeMarkdown },
    syntaxConfig: getThemedSyntaxConfig(),
    ...(docsRoot !== undefined && { docsRoot }),
  };
}
