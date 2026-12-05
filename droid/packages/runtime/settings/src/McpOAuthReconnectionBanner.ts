import * as fs from 'fs';

import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

import { logWarn } from '@factory/logging';

import { readRegularFileTextSync } from '../../json-store/src';

import type {
  McpOAuthReconnectionBannerOptions,
  McpOAuthReconnectionBannerStatus,
} from './types';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasApiKeyField(config: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(config, 'apiKey');
}

function isOAuthStyleHttpMcpConfig(config: unknown): boolean {
  return (
    isObjectRecord(config) && config.type === 'http' && !hasApiKeyField(config)
  );
}

function fileExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function readOAuthStyleHttpServerNames(filePath: string): string[] {
  let content: string;
  try {
    content = readRegularFileTextSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    logWarn('[McpOAuthReconnectionBanner] Failed to read MCP config file', {
      path: filePath,
      cause: error,
    });
    return [];
  }

  const parseErrors: ParseError[] = [];
  const parsed: unknown = parseJsonc(content, parseErrors);
  if (parseErrors.length > 0 || !isObjectRecord(parsed)) {
    logWarn('[McpOAuthReconnectionBanner] Failed to parse MCP config file', {
      path: filePath,
      count: parseErrors.length,
    });
    return [];
  }

  const servers = parsed.mcpServers;
  if (!isObjectRecord(servers)) {
    return [];
  }

  return Object.entries(servers)
    .filter(([, config]) => isOAuthStyleHttpMcpConfig(config))
    .map(([name]) => name);
}

/**
 * Synchronous on purpose: mcp.json commits by rename, and on Windows a rename
 * cannot replace a file another handle holds open across an event-loop turn.
 */
export function getMcpOAuthReconnectionBannerStatus({
  oauthDataFilePath,
  mcpConfigFilePaths,
}: McpOAuthReconnectionBannerOptions): McpOAuthReconnectionBannerStatus {
  if (fileExists(oauthDataFilePath)) {
    return { shouldShow: false, serverNames: [] };
  }

  const names = new Set<string>();
  const uniqueConfigPaths = [...new Set(mcpConfigFilePaths)];
  for (const filePath of uniqueConfigPaths) {
    const serverNames = readOAuthStyleHttpServerNames(filePath);
    for (const serverName of serverNames) {
      names.add(serverName);
    }
  }

  const serverNames = [...names].sort((left, right) =>
    left.localeCompare(right)
  );
  return { shouldShow: serverNames.length > 0, serverNames };
}
