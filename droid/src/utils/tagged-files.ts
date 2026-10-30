import fs from 'node:fs';
import path from 'node:path';

import {
  MAX_LINES_TO_VIEW,
  MAX_CHARS_TO_VIEW,
} from '@factory/droid-core/tools/definitions';
import { sliceContentByLines } from '@factory/droid-core/tools/utils/line-slice-utils';
import {
  SYSTEM_REMINDER_START,
  SYSTEM_REMINDER_END,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';

import { fetchFileContent } from '@/tools/executors/client/file-tools/utils';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { extractTaggedFiles } from '@/utils/extractTaggedFiles';

// Maximum number of items to show in a directory listing
const MAX_DIRECTORY_ITEMS = 100;

/**
 * Paths, file contents, directory entries, and error messages are all
 * user- or filesystem-supplied bytes; a literal delimiter in them would open
 * or close the reminder early. Escaped after slicing so the line and
 * character budgets still measure the raw content.
 */
function reminderBlock(body: string): TextBlock {
  return {
    type: MessageContentBlockType.Text,
    text: `${SYSTEM_REMINDER_START}\n${escapeUserMessageSystemTags(body)}\n${SYSTEM_REMINDER_END}`,
  };
}

/**
 * Build system reminder blocks for any files or directories tagged in the user message.
 * Returns pairs of reminders per item: (1) tag notice, (2) contents or error.
 */
export async function buildTaggedPathReminderBlocks(
  userMessage: string,
  cwd: string
): Promise<TextBlock[]> {
  const blocks: TextBlock[] = [];
  const startTime = performance.now();

  try {
    const taggedFiles = extractTaggedFiles(userMessage, cwd);
    if (taggedFiles.length === 0) return blocks;

    for (const file of taggedFiles) {
      if (file.isDirectory) {
        // Handle directory
        blocks.push(
          reminderBlock(`User tagged directory: ${file.absolutePath}`)
        );

        try {
          const contents = await fs.promises.readdir(file.absolutePath);

          // Truncate large directories
          const totalItems = contents.length;
          const itemsToShow = contents.slice(0, MAX_DIRECTORY_ITEMS);
          const isTruncated = totalItems > MAX_DIRECTORY_ITEMS;

          // Sort and annotate directories with trailing slash
          const annotatedItems: string[] = [];
          for (const item of itemsToShow.sort()) {
            const fullPath = path.join(file.absolutePath, item);
            try {
              const itemStats = await fs.promises.stat(fullPath);
              annotatedItems.push(itemStats.isDirectory() ? `${item}/` : item);
            } catch {
              // If we can't stat, just add the item without annotation
              annotatedItems.push(item);
            }
          }

          const listing = annotatedItems.join('\n');
          const truncationNote = isTruncated
            ? ` [showing first ${MAX_DIRECTORY_ITEMS} of ${totalItems}]`
            : '';
          const header = `Contents of directory ${file.absolutePath} (${totalItems} item${totalItems === 1 ? '' : 's'}${truncationNote}):\n`;

          blocks.push(reminderBlock(`${header}${listing}`));
        } catch (error) {
          const errMsg =
            error instanceof Error ? error.message : 'Unable to list directory';
          blocks.push(
            reminderBlock(
              `Could not list contents of ${file.absolutePath}: ${errMsg}`
            )
          );
        }
      } else {
        // Handle file
        blocks.push(reminderBlock(`User tagged file: ${file.absolutePath}`));

        // Include file contents (truncated to MAX_LINES_TO_VIEW)
        const relativeToCwd = path
          .relative(cwd, file.absolutePath)
          .replace(/\\/g, '/');
        const result = await fetchFileContent({
          repoPath: cwd,
          filePath: relativeToCwd,
        });

        if (result.success && typeof result.content === 'string') {
          const slice = sliceContentByLines(result.content, {
            maxLines: MAX_LINES_TO_VIEW,
            maxChars: MAX_CHARS_TO_VIEW,
          });
          const header = `Contents of ${file.absolutePath} (lines ${slice.actualStart}–${slice.actualEnd} of ${slice.totalLines}${slice.isTruncated ? ' [truncated]' : ''}):\n`;
          blocks.push(reminderBlock(`${header}${slice.content}`));
        } else {
          const errMsg = result.error?.userError || 'Unable to read file';
          blocks.push(
            reminderBlock(
              `Could not include contents of ${file.absolutePath}: ${errMsg}`
            )
          );
        }
      }
    }

    logInfo('[TaggedPathReminders] Built reminders', {
      count: blocks.length,
      durationMs: Math.round(performance.now() - startTime),
      fileCount: taggedFiles.length,
    });
  } catch (e) {
    logWarn('[TaggedPathReminders] Failed building reminders', { error: e });
  }

  return blocks;
}
