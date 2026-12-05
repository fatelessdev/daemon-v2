import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import { readRegularFileTextSync } from '@factory/runtime/json-store';
import { formatJsoncParseError } from '@factory/runtime/settings';

import { getUserAndProjectMcpConfigPaths } from '@/services/mcp/mcpConfigPresence';

export function findMcpConfigParseErrorSync(
  filePath: string
): { path: string; message: string } | null {
  let content: string;
  try {
    content = readRegularFileTextSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return {
      path: filePath,
      message:
        error instanceof Error ? error.message : 'Failed to read mcp.json',
    };
  }

  const errors: ParseError[] = [];
  parseJsonc(content, errors);
  if (errors.length === 0) return null;

  return {
    path: filePath,
    message: formatJsoncParseError(content, errors),
  };
}

export async function findFirstMcpConfigParseError(
  gitRoot: string | null
): Promise<{ path: string; message: string } | null> {
  for (const filePath of getUserAndProjectMcpConfigPaths(gitRoot)) {
    const error = findMcpConfigParseErrorSync(filePath);
    if (error) return error;
  }
  return null;
}
