import { createZipBuilder } from '../zip';

import type { ZipBuilderOptions } from '../zip/types';
import type { BugReportFile } from './types';

/**
 * Zips the files with deflate, in the zip worker where there is one unless
 * `options` keep it on the calling thread. A later file with the same name
 * replaces the earlier one.
 */
export async function buildBugReportZip(
  files: BugReportFile[],
  options?: ZipBuilderOptions
): Promise<Uint8Array> {
  const contentByName = new Map<string, string>();
  for (const file of files) {
    contentByName.set(file.name, file.content);
  }
  const zip = createZipBuilder(options);
  const encoder = new TextEncoder();
  try {
    for (const [name, content] of contentByName) {
      await zip.addFile({
        bytes: encoder.encode(content),
        compress: true,
        path: name,
      });
    }
    const archive = await zip.finish();
    return new Uint8Array(await archive.arrayBuffer());
  } catch (error) {
    zip.abort();
    throw error;
  }
}
