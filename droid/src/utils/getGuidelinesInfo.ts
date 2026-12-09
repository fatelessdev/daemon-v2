import path from 'path';

import { logWarn } from '@factory/logging';

import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import {
  formatSkippedGuidelineNote,
  wrapGuidelineContent,
} from '@/utils/agentsMdGuidelines';
import { DynamicContextDiscovery } from '@/utils/dynamicContextDiscovery';
import { GuidelineSurface, GuidelineTag } from '@/utils/enums';
import {
  scanAgentsMdGuidelines,
  scanDesignMdGuidelines,
} from '@/utils/factoryPaths';
import type {
  CommandBlock,
  GuidelineFile,
  SkippedGuideline,
} from '@/utils/types';

const MAX_GUIDELINES_TOTAL_SIZE = 80_000; // 80k characters
// A cut file is included only when more than its wrapper and note fits.
const MIN_TRUNCATED_BLOCK_SIZE = 200;
// Room left for the wrapper and truncation note, which together take 99.
const TRUNCATION_OVERHEAD = 100;
const TRUNCATION_NOTE = `... [truncated - guidelines exceed ${MAX_GUIDELINES_TOTAL_SIZE} character limit]`;

function getGuidelineDisplayPath(guideline: {
  filePath: string;
  fileName: string;
  isPersonal: boolean;
}): string {
  if (!guideline.isPersonal) {
    return guideline.filePath;
  }

  return `~/${path.basename(path.dirname(guideline.filePath))}/${guideline.fileName}`;
}

/**
 * Renders guideline files that exist but were refused, so the model can tell
 * the user why their rules are missing instead of the file vanishing silently.
 */
function getSkippedGuidelineBlocks(
  skipped: ReadonlyArray<SkippedGuideline<readonly string[]>>
): CommandBlock[] {
  return skipped.map((guideline) => ({
    cmd: `cat ${getGuidelineDisplayPath(guideline)}`,
    out: formatSkippedGuidelineNote(guideline.reason, guideline.fileName),
  }));
}

/**
 * Wraps guideline files in order within the shared size budget, measured on
 * the escaped, wrapped text the model reads: whole files while they fit, then
 * the first that does not, cut to the space left. Only whole files count as
 * included, so a cut one stays eligible for dynamic discovery.
 */
function getBudgetedGuidelineBlocks(
  guidelines: ReadonlyArray<GuidelineFile<readonly string[]>>,
  tag: GuidelineTag,
  truncationWarning: string
): { blocks: CommandBlock[]; includedFilePaths: string[] } {
  const blocks: CommandBlock[] = [];
  const includedFilePaths: string[] = [];
  let totalSize = 0;

  for (const guideline of guidelines) {
    const cmd = `cat ${getGuidelineDisplayPath(guideline)}`;
    const content = guideline.content.trimEnd();
    const out = wrapGuidelineContent(tag, content);

    if (totalSize + out.length > MAX_GUIDELINES_TOTAL_SIZE) {
      const remainingSpace = MAX_GUIDELINES_TOTAL_SIZE - totalSize;
      if (remainingSpace > MIN_TRUNCATED_BLOCK_SIZE) {
        blocks.push({
          cmd,
          out: wrapGuidelineContent(tag, content, {
            maxContentChars: remainingSpace - TRUNCATION_OVERHEAD,
            note: TRUNCATION_NOTE,
          }),
        });
      }
      logWarn(truncationWarning, {
        totalCount: guidelines.length,
        fileCount: blocks.length,
        skippedCount: guidelines.length - blocks.length,
      });
      break;
    }

    blocks.push({ cmd, out });
    includedFilePaths.push(guideline.filePath);
    totalSize += out.length;
  }

  return { blocks, includedFilePaths };
}

/** The project's AGENTS.md files for `currentFolder`, as the environment block shows them. */
export async function getGuidelinesInfo(
  currentFolder: string
): Promise<CommandBlock[]> {
  if (isHackbotAirgapSession()) return [];
  const { guidelines, skipped } = await scanAgentsMdGuidelines({
    startPath: currentFolder,
    surface: GuidelineSurface.Project,
  });
  const { blocks, includedFilePaths } = getBudgetedGuidelineBlocks(
    guidelines,
    GuidelineTag.Coding,
    'Guidelines truncated due to size limit'
  );
  DynamicContextDiscovery.getInstance().seedLoadedGuidelines(
    includedFilePaths,
    skipped.map((guideline) => guideline.filePath)
  );
  return [...blocks, ...getSkippedGuidelineBlocks(skipped)];
}

/** The project's DESIGN.md files for `currentFolder`, as the environment block shows them. */
export async function getDesignGuidelinesInfo(
  currentFolder: string
): Promise<CommandBlock[]> {
  if (isHackbotAirgapSession()) return [];
  const { guidelines, skipped } = await scanDesignMdGuidelines({
    startPath: currentFolder,
    surface: GuidelineSurface.Project,
  });
  const { blocks } = getBudgetedGuidelineBlocks(
    guidelines,
    GuidelineTag.Design,
    'Design guidelines truncated due to size limit'
  );
  return [...blocks, ...getSkippedGuidelineBlocks(skipped)];
}

/**
 * The user's personal AGENTS.md then DESIGN.md files, each kind within its
 * own budget, so no project file can crowd them out. Dynamic discovery only
 * walks project directories, so there is no loaded state to seed.
 */
export async function getPersonalGuidelinesInfo(): Promise<CommandBlock[]> {
  if (isHackbotAirgapSession()) return [];
  const options = { surface: GuidelineSurface.Personal };
  const [coding, design] = await Promise.all([
    scanAgentsMdGuidelines(options),
    scanDesignMdGuidelines(options),
  ]);
  return [
    ...getBudgetedGuidelineBlocks(
      coding.guidelines,
      GuidelineTag.Coding,
      'Personal guidelines truncated due to size limit'
    ).blocks,
    ...getSkippedGuidelineBlocks(coding.skipped),
    ...getBudgetedGuidelineBlocks(
      design.guidelines,
      GuidelineTag.Design,
      'Personal design guidelines truncated due to size limit'
    ).blocks,
    ...getSkippedGuidelineBlocks(design.skipped),
  ];
}
