import fs from 'node:fs';
import path from 'node:path';

import {
  assertSupportedMcpServers,
  McpServer,
  RequestError,
  type AvailableCommand as V2AvailableCommand,
  type McpServer as V2McpServer,
  type SessionConfigOption as V2SessionConfigOption,
  type SessionConfigSelectGroup as V2SessionConfigSelectGroup,
  type SessionConfigSelectOption as V2SessionConfigSelectOption,
  type SessionConfigSelectOptions as V2SessionConfigSelectOptions,
  type SetSessionConfigOptionRequest as V2SetSessionConfigOptionRequest,
} from '@agentclientprotocol/sdk/experimental/v2';

import { MetaError } from '@factory/logging/errors';

import type { AcpMcpServerInput, AvailableCommand } from '@/acp/types';
import { buildV2McpCapabilities } from '@/acp/v2/capabilities';

import type {
  SessionConfigOption as V1SessionConfigOption,
  SessionConfigSelectOption as V1SessionConfigSelectOption,
  SessionConfigSelectOptions as V1SessionConfigSelectOptions,
} from '@agentclientprotocol/sdk/unstable';

/**
 * Validates that a working directory path is absolute. Used for ACP v2
 * `cwd` fields typed as `AbsolutePath` (e.g., `session/list` cwd filter).
 */
export function requireAbsolutePath(cwd: string): void {
  if (typeof cwd !== 'string' || cwd.length === 0 || !path.isAbsolute(cwd)) {
    throw RequestError.invalidParams(
      { cwd },
      `Working directory must be an absolute path: ${String(cwd)}`
    );
  }
}

/**
 * Validates that `cwd` is an absolute path pointing to an existing directory.
 * Rejects relative, missing, or non-directory paths with `-32602`.
 */
export function requireAbsoluteExistingCwd(cwd: string): void {
  requireAbsolutePath(cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw RequestError.invalidParams(
      { cwd },
      `Working directory does not exist: ${cwd}`
    );
  }
  if (!stat.isDirectory()) {
    throw RequestError.invalidParams(
      { cwd },
      `Working directory is not a directory: ${cwd}`
    );
  }
}

/**
 * Validates v2 `mcpServers` against our supported v2 MCP transports (`stdio`
 * and `http`, rejecting duplicate names, missing/unsupported transports such
 * as `sse`/`acp`, empty names, and relative stdio commands with `-32602`).
 */
export function validateV2McpServers(
  mcpServers: ReadonlyArray<V2McpServer> | null | undefined
): AcpMcpServerInput[] | undefined {
  if (!mcpServers || mcpServers.length === 0) return undefined;

  assertSupportedMcpServers(mcpServers, buildV2McpCapabilities());

  return mcpServers.map((server): AcpMcpServerInput => {
    if (typeof server.name !== 'string' || server.name.length === 0) {
      throw RequestError.invalidParams(
        { name: server.name },
        'MCP server name must be a non-empty string'
      );
    }
    if (McpServer.isStdio(server)) {
      if (!path.isAbsolute(server.command)) {
        throw RequestError.invalidParams(
          { name: server.name, command: server.command },
          `MCP server command must be an absolute path: ${server.command}`
        );
      }
      return server;
    }
    if (McpServer.isHttp(server)) {
      return server;
    }
    // Narrow past SDK extension/unknown variants already rejected by assertSupportedMcpServers.
    throw RequestError.invalidParams(
      { name: server.name },
      'Unsupported MCP server transport'
    );
  });
}

function toV2SelectOption(
  option: V1SessionConfigSelectOption
): V2SessionConfigSelectOption {
  return {
    value: option.value,
    name: option.name,
    ...(option.description !== undefined && {
      description: option.description,
    }),
    ...(option._meta !== undefined && { _meta: option._meta }),
  };
}

function toV2SelectOptions(
  options: V1SessionConfigSelectOptions
): V2SessionConfigSelectOptions {
  if (options.length === 0) return [];
  const first = options[0];
  if (first && 'group' in first) {
    return options.map((entry): V2SessionConfigSelectGroup => {
      if (!('group' in entry)) {
        throw new MetaError('Mixed grouped and flat select options');
      }
      return {
        groupId: entry.group,
        name: entry.name,
        options: entry.options.map(toV2SelectOption),
        ...(entry._meta !== undefined && { _meta: entry._meta }),
      };
    });
  }
  return options.map((entry): V2SessionConfigSelectOption => {
    if ('group' in entry) {
      throw new MetaError('Mixed flat and grouped select options');
    }
    return toV2SelectOption(entry);
  });
}

/**
 * Maps internal/v1 `SessionConfigOption[]` (`id`) to ACP v2
 * `SessionConfigOption[]` (`configId`).
 */
export function toV2SessionConfigOptions(
  options: ReadonlyArray<V1SessionConfigOption>
): V2SessionConfigOption[] {
  return options.map((option): V2SessionConfigOption => {
    const base = {
      configId: option.id,
      name: option.name,
      ...(option.description !== undefined && {
        description: option.description,
      }),
      ...(option.category !== undefined && { category: option.category }),
      ...(option._meta !== undefined && { _meta: option._meta }),
    };

    if (option.type === 'boolean') {
      return {
        ...base,
        type: 'boolean',
        currentValue: option.currentValue,
      };
    }

    return {
      ...base,
      type: 'select',
      currentValue: option.currentValue,
      options: toV2SelectOptions(option.options),
    };
  });
}

/**
 * Maps protocol-neutral slash commands to ACP v2 `AvailableCommand[]` with
 * `type: "command"`, enforcing v2's no-whitespace and uniqueness guarantees.
 */
export function toV2AvailableCommands(
  commands: ReadonlyArray<AvailableCommand>
): V2AvailableCommand[] {
  const seen = new Set<string>();
  const result: V2AvailableCommand[] = [];
  for (const command of commands) {
    if (!command.name || /\s/.test(command.name) || seen.has(command.name)) {
      continue;
    }
    seen.add(command.name);
    result.push({
      type: 'command',
      name: command.name,
      description: command.description,
    });
  }
  return result;
}

/**
 * Extracts a typed value from a v2 `session/set_config_option` request,
 * rejecting unsupported value types or mismatched value payloads with `-32602`.
 */
export function parseV2SetConfigOptionValue(
  params: Pick<V2SetSessionConfigOptionRequest, 'configId' | 'type' | 'value'>
): { type: 'id'; value: string } | { type: 'boolean'; value: boolean } {
  if (params.type === 'id') {
    if (typeof params.value !== 'string') {
      throw RequestError.invalidParams(
        { configId: params.configId, type: params.type, value: params.value },
        `Config option ${params.configId} requires a string value for type "id"`
      );
    }
    return { type: 'id', value: params.value };
  }

  if (params.type === 'boolean') {
    if (typeof params.value !== 'boolean') {
      throw RequestError.invalidParams(
        { configId: params.configId, type: params.type, value: params.value },
        `Config option ${params.configId} requires a boolean value for type "boolean"`
      );
    }
    return { type: 'boolean', value: params.value };
  }

  throw RequestError.invalidParams(
    { configId: params.configId, type: params.type },
    `Unsupported config option value type: ${String(params.type)}`
  );
}
