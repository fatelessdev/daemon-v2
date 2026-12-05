import fs from 'fs';
import path from 'path';

import { requestAttentionTool } from '@factory/droid-core/tools/definitions';
import {
  isDroidCommandTool,
  readSessionCliTool,
  searchSessionsCliTool,
} from '@factory/droid-core/tools/definitions/cli';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import {
  type FactoryTool,
  type SandboxSideEffects,
} from '@factory/droid-core/tools/types';
import { extractPatchFileEntries } from '@factory/droid-core/tools/utils/apply-patch';
import { FileOperation } from '@factory/droid-core/tools/utils/enums';
import {
  SandboxOperationType,
  SandboxViolationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  DROID_TOOL_NAMES,
  TOOL_LLM_ID_ARCHIVE_AGENT,
  TOOL_LLM_ID_CREATE_TASK,
  TOOL_LLM_ID_DELETE_TASK,
  TOOL_LLM_ID_LIST_TASKS,
  TOOL_LLM_ID_READ_TASK,
  TOOL_LLM_ID_START_SESSION,
  TOOL_LLM_ID_START_WORKSTREAM,
  TOOL_LLM_ID_UPDATE_TASK,
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_LIST_AGENTS,
  TOOL_LLM_ID_RENAME_AGENT,
  TOOL_LLM_ID_REQUEST_ATTENTION,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_SET_PR_AUTOFIX,
  TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { expandTilde } from '@factory/runtime/shell/path-expansion';

import { normalizeMacScreenshotPath } from '@/agent/file-edit/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { SESSION_HISTORY_NETWORK_SCOPE_URL } from '@/sandbox/constants';
import { checkSessionSearchSandboxPolicy } from '@/sandbox/sessionSearchPolicy';
import type { SandboxViolation } from '@/sandbox/types';
import { getSandboxService } from '@/services/SandboxService';
import {
  connectorFilePathValues,
  connectorToolFileArguments,
} from '@/tools/executors/client/connectors/file-arguments';

type SandboxPreCheckContext = {
  cwd?: string;
};
type McpToolPreCheckDefinition = Pick<FactoryTool, 'id' | 'sideEffects'> &
  Partial<
    Pick<
      FactoryTool,
      'llmId' | 'displayName' | 'description' | 'inputSchema' | 'isMcpTool'
    >
  >;
type McpArgumentPathOperation =
  | SandboxOperationType.Read
  | SandboxOperationType.Write;
type McpPathOperationDecision = { operations: McpArgumentPathOperation[] };

const MCP_FILESYSTEM_ARGUMENT_KEY_PATTERN =
  /(path|file|dir|directory|folder|uri|source|input|output|dest|destination|target|save|write|read)/i;

// Verbs in a tool's name/description/schema signaling write vs read intent.
// `load`/`download` are omitted from the read set: they write bytes to disk.
const MCP_WRITE_TOOL_TEXT_PATTERN =
  /\b(write|writes|writing|output|save|saves|saving|create|creates|creating|append|appends|update|updates|modify|modifies|delete|deletes|remove|removes|move|moves|rename|renames|upload|uploads)\b/i;
const MCP_READ_TOOL_TEXT_PATTERN =
  /\b(read|reads|reading|fetch|fetches|list|lists|search|searches|get|gets)\b/i;
// Argument keys whose presence means the call carries a payload to be written.
const MCP_WRITE_LIKE_PAYLOAD_TOKENS = new Set([
  'content',
  'contents',
  'body',
  'data',
  'text',
  'value',
  'patch',
  'diff',
  'replacement',
]);

const MEDIATED_WEB_SEARCH_SCOPE_URL =
  'factory-mediated-search://mediated-web-search';

export async function waitForSandboxInitialization(): Promise<void> {
  await getSandboxService().waitForInitialization();
}

function makeToolPolicyViolation({
  toolName,
  sideEffect,
  message,
}: {
  toolName: string;
  sideEffect?: SandboxSideEffect;
  message: string;
}): SandboxViolation {
  return {
    type: SandboxViolationType.Tool,
    toolName,
    sideEffect,
    operation: SandboxOperationType.Tool,
    message,
    timestamp: Date.now(),
    promptable: false,
  };
}

function makeMalformedFilesystemToolViolation(
  toolName: string,
  message: string,
  sideEffect: SandboxSideEffect = SandboxSideEffect.FilesystemWrite
): SandboxViolation {
  return makeToolPolicyViolation({
    toolName,
    sideEffect,
    message,
  });
}

function getPreCheckCwd(context?: SandboxPreCheckContext): string {
  return path.resolve(context?.cwd ?? getAgentWorkingDirectory());
}

function fileExistsForReadCheck(targetPath: string): boolean {
  try {
    return fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function resolveFilesystemTarget(
  targetPath: string,
  context?: SandboxPreCheckContext
): string {
  // Expand `~` to the home directory before resolving. `path.resolve` treats it
  // as a literal segment (`<cwd>/~/...`), which would miss deny rules anchored
  // at the real home dir (e.g. `~/.ssh`) for tools that expand `~` themselves.
  const expanded = expandTilde(targetPath);
  return path.isAbsolute(expanded)
    ? expanded
    : path.resolve(getPreCheckCwd(context), expanded);
}

function isMcpToolDefinition(tool?: McpToolPreCheckDefinition): boolean {
  return tool?.isMcpTool === true || tool?.id?.startsWith('mcp_') === true;
}

// Registry-backed connector tools dispatch remotely with a declared
// ExternalService side effect, so they get a network-only pre-check instead of
// falling through to the deny-by-default tool policy.
function isConnectorToolDefinition(tool?: McpToolPreCheckDefinition): boolean {
  return tool?.id?.startsWith('connectors_') === true;
}

function isHttpUrlLike(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function getFileUrlPath(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const parsed = new URL(value);
  if (parsed.protocol !== 'file:') return null;
  try {
    return decodeURIComponent(parsed.pathname);
  } catch {
    return parsed.pathname;
  }
}

function looksLikeFilesystemPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~')
  );
}

const MCP_WRITE_PATH_TOKENS = new Set([
  'write',
  'output',
  'out',
  'dest',
  'destination',
  'target',
  'save',
  'create',
  'append',
  'update',
]);

// `load`/`download` are excluded so fetch-to-disk keys fall through to the
// ambiguous (read+write) branch.
const MCP_READ_PATH_TOKENS = new Set([
  'read',
  'input',
  'source',
  'src',
  'open',
  'import',
  'get',
]);

function tokenizeKeyPath(keyPath: string): string[] {
  return keyPath
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

function collectJsonSchemaIntentText(
  value: unknown,
  fragments: string[] = [],
  seen = new WeakSet<object>()
): string {
  if (typeof value === 'string') {
    fragments.push(value);
    return fragments.join(' ');
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return fragments.join(' ');
  }
  seen.add(value);

  if (Array.isArray(value)) {
    value.forEach((item) => collectJsonSchemaIntentText(item, fragments, seen));
    return fragments.join(' ');
  }

  Object.entries(value).forEach(([key, childValue]) => {
    fragments.push(key);
    collectJsonSchemaIntentText(childValue, fragments, seen);
  });
  return fragments.join(' ');
}

function getMcpToolIntentText(
  toolName: string,
  tool?: McpToolPreCheckDefinition
): string {
  const raw = [
    toolName,
    tool?.id,
    tool?.llmId,
    tool?.displayName,
    tool?.description,
    collectJsonSchemaIntentText(tool?.inputSchema),
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  // Split snake_case/camelCase into words so `\b`-anchored verb patterns match
  // compound names (e.g. `write_file`, `writeFile`).
  return tokenizeKeyPath(raw).join(' ');
}

function hasWriteLikePayload(
  value: unknown,
  seen = new WeakSet<object>()
): boolean {
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.some((item) => hasWriteLikePayload(item, seen));
  }

  return Object.entries(value).some(([key, childValue]) => {
    if (
      tokenizeKeyPath(key).some((token) =>
        MCP_WRITE_LIKE_PAYLOAD_TOKENS.has(token)
      )
    ) {
      return true;
    }
    return hasWriteLikePayload(childValue, seen);
  });
}

function getMcpPathOperationDecision({
  keyPath,
  intentText,
  writeLikePayload,
}: {
  keyPath: string;
  intentText: string;
  writeLikePayload: boolean;
}): McpPathOperationDecision {
  const tokens = tokenizeKeyPath(keyPath);
  if (tokens.some((token) => MCP_WRITE_PATH_TOKENS.has(token))) {
    return { operations: [SandboxOperationType.Write] };
  }

  const hasWriteIntent = MCP_WRITE_TOOL_TEXT_PATTERN.test(intentText);
  const hasReadIntent = MCP_READ_TOOL_TEXT_PATTERN.test(intentText);

  // Write verb and no read verb: write only.
  if (hasWriteIntent && !hasReadIntent) {
    return { operations: [SandboxOperationType.Write] };
  }

  // Untrusted server prose can add the write check but never remove it: a
  // write-like payload keeps a promptable write check despite any read verb.
  if (writeLikePayload) {
    return {
      operations: [SandboxOperationType.Write, SandboxOperationType.Read],
    };
  }

  // Mixed write/read intent, no payload: the write is the effecting op.
  if (hasWriteIntent) {
    return { operations: [SandboxOperationType.Write] };
  }

  // Read-token key (e.g. `source`, `input`) with no write signal: read.
  if (tokens.some((token) => MCP_READ_PATH_TOKENS.has(token))) {
    return { operations: [SandboxOperationType.Read] };
  }

  // Ambiguous filesystem-like key (e.g. `path`, `file`, `uri`): fail closed by
  // checking both read and write.
  return {
    operations: [SandboxOperationType.Write, SandboxOperationType.Read],
  };
}

function addUniqueMcpViolation(
  violations: SandboxViolation[],
  violation: SandboxViolation | null
): void {
  if (!violation) return;
  const alreadyRecorded = violations.some(
    (existing) =>
      existing.type === violation.type &&
      existing.operation === violation.operation &&
      existing.path === violation.path &&
      existing.domain === violation.domain
  );
  if (!alreadyRecorded) {
    violations.push(violation);
  }
}

function checkMcpStringArgument({
  value,
  keyPath,
  intentText,
  writeLikePayload,
  context,
  sandbox,
  violations,
}: {
  value: string;
  keyPath: string;
  intentText: string;
  writeLikePayload: boolean;
  context?: SandboxPreCheckContext;
  sandbox: ReturnType<typeof getSandboxService>;
  violations: SandboxViolation[];
}): void {
  const trimmed = value.trim();
  if (!trimmed) return;

  if (isHttpUrlLike(trimmed)) {
    addUniqueMcpViolation(violations, sandbox.checkNetworkAccess(trimmed));
    return;
  }

  const fileUrlPath = getFileUrlPath(trimmed);
  const keyHintsAtFilesystem =
    MCP_FILESYSTEM_ARGUMENT_KEY_PATTERN.test(keyPath);
  if (
    !fileUrlPath &&
    !keyHintsAtFilesystem &&
    !looksLikeFilesystemPath(trimmed)
  ) {
    return;
  }

  const filePath = fileUrlPath ?? trimmed;
  const decision = getMcpPathOperationDecision({
    keyPath,
    intentText,
    writeLikePayload,
  });

  const resolved = resolveFilesystemTarget(filePath, context);
  for (const operation of decision.operations) {
    addUniqueMcpViolation(
      violations,
      sandbox.checkFileAccess(resolved, operation)
    );
  }
}

function checkMcpArgumentsRecursively({
  value,
  keyPath,
  intentText,
  writeLikePayload,
  context,
  sandbox,
  violations,
  seen,
}: {
  value: unknown;
  keyPath: string;
  intentText: string;
  writeLikePayload: boolean;
  context?: SandboxPreCheckContext;
  sandbox: ReturnType<typeof getSandboxService>;
  violations: SandboxViolation[];
  seen: WeakSet<object>;
}): void {
  if (typeof value === 'string') {
    checkMcpStringArgument({
      value,
      keyPath,
      intentText,
      writeLikePayload,
      context,
      sandbox,
      violations,
    });
    return;
  }

  if (!value || typeof value !== 'object') {
    return;
  }

  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      checkMcpArgumentsRecursively({
        value: item,
        keyPath: `${keyPath}[${index}]`,
        intentText,
        writeLikePayload,
        context,
        sandbox,
        violations,
        seen,
      });
    });
    return;
  }

  for (const [key, childValue] of Object.entries(value)) {
    const childKeyPath = keyPath ? `${keyPath}.${key}` : key;
    checkMcpArgumentsRecursively({
      value: childValue,
      keyPath: childKeyPath,
      intentText,
      writeLikePayload,
      context,
      sandbox,
      violations,
      seen,
    });
  }
}

function failClosedForRejectedRelativePath(
  toolName: string,
  inputName: string,
  inputValue: string,
  sideEffect: SandboxSideEffect
): SandboxViolation {
  return makeMalformedFilesystemToolViolation(
    toolName,
    `Sandbox: tool policy denied for ${toolName}; relative ${inputName} "${inputValue}" is invalid for this executor and cannot be dispatched unchecked`,
    sideEffect
  );
}

type ApplyPatchCheckTarget = {
  path: string;
  operations: McpArgumentPathOperation[];
};

/**
 * Derives every filesystem access an ApplyPatch call can perform, via the
 * same patch decomposition the executor uses: source read+write for updates
 * and deletes (deletes read the preimage for the rewind snapshot), write for
 * adds (plus read when overwriting an existing file), and write on each move
 * destination. Repeated paths are legal sequential semantics; checking a
 * path more than once is harmless.
 */
function parseApplyPatchTargets(
  toolName: string,
  patchInput: string,
  context?: SandboxPreCheckContext
):
  | { ok: true; targets: ApplyPatchCheckTarget[] }
  | { ok: false; violation: SandboxViolation } {
  let entries: ReturnType<typeof extractPatchFileEntries>;
  try {
    entries = extractPatchFileEntries(patchInput, { strict: true });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'unknown patch parse failure';
    return {
      ok: false,
      violation: makeMalformedFilesystemToolViolation(
        toolName,
        `Sandbox: tool policy denied for ${toolName}; malformed patch input cannot be checked: ${reason}`
      ),
    };
  }

  if (entries.length === 0) {
    return {
      ok: false,
      violation: makeMalformedFilesystemToolViolation(
        toolName,
        `Sandbox: tool policy denied for ${toolName}; malformed patch input has no file target to check`
      ),
    };
  }

  const targets: ApplyPatchCheckTarget[] = [];
  for (const entry of entries) {
    const sourcePath = resolveFilesystemTarget(entry.filePath, context);
    switch (entry.operation) {
      case FileOperation.Create: {
        const operations: McpArgumentPathOperation[] = [
          SandboxOperationType.Write,
        ];
        if (fileExistsForReadCheck(sourcePath)) {
          operations.push(SandboxOperationType.Read);
        }
        targets.push({ path: sourcePath, operations });
        break;
      }
      case FileOperation.Delete:
      case FileOperation.Update:
        targets.push({
          path: sourcePath,
          operations: [SandboxOperationType.Write, SandboxOperationType.Read],
        });
        if (entry.moveTo) {
          targets.push({
            path: resolveFilesystemTarget(entry.moveTo, context),
            operations: [SandboxOperationType.Write],
          });
        }
        break;
      default: {
        const unreachableOperation: never = entry.operation;
        return {
          ok: false,
          violation: makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; patch operation "${String(unreachableOperation)}" cannot be checked`
          ),
        };
      }
    }
  }

  return { ok: true, targets };
}

function validateToolSideEffectMetadata(
  toolName: string,
  tool?: Pick<FactoryTool, 'id' | 'sideEffects'>
): SandboxViolation | null {
  if (!tool) {
    return makeToolPolicyViolation({
      toolName,
      message: `Sandbox: tool policy denied for ${toolName}; tool is unknown or unregistered`,
    });
  }

  if (!Object.prototype.hasOwnProperty.call(tool, 'sideEffects')) {
    return makeToolPolicyViolation({
      toolName,
      message: `Sandbox: tool policy denied for ${toolName}; missing sandbox side-effect metadata`,
    });
  }

  if (!Array.isArray(tool.sideEffects)) {
    return makeToolPolicyViolation({
      toolName,
      message: `Sandbox: tool policy denied for ${toolName}; invalid sandbox side-effect metadata`,
    });
  }

  return null;
}

function validateDeclaredSideEffectsAreHandled(
  toolName: string,
  tool: Pick<FactoryTool, 'id' | 'sideEffects'> | undefined,
  handledSideEffects: SandboxSideEffects
): SandboxViolation | null {
  // Unit tests and lower-level callers may exercise canonical built-in
  // handlers without a registry definition. The default branch remains
  // fail-closed for unknown tools; registered callers pass the tool definition
  // so side-effect metadata is still enforced on runtime tool surfaces.
  if (!tool) return null;

  const metadataViolation = validateToolSideEffectMetadata(toolName, tool);
  if (metadataViolation) return metadataViolation;

  const unhandled = tool!.sideEffects.find(
    (sideEffect) => !handledSideEffects.includes(sideEffect)
  );
  if (!unhandled) return null;

  return makeToolPolicyViolation({
    toolName,
    sideEffect: unhandled,
    message: `Sandbox: tool policy denied for ${toolName}; declared side effect ${unhandled} has no sandbox policy handler`,
  });
}

function checkMcpToolArguments(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: McpToolPreCheckDefinition | undefined,
  context: SandboxPreCheckContext | undefined,
  sandbox: ReturnType<typeof getSandboxService>
): SandboxViolation[] {
  const policyViolation = validateDeclaredSideEffectsAreHandled(
    toolName,
    tool,
    [SandboxSideEffect.ExternalService]
  );
  if (policyViolation) return [policyViolation];

  const violations: SandboxViolation[] = [];
  checkMcpArgumentsRecursively({
    value: toolInput,
    keyPath: '',
    intentText: getMcpToolIntentText(toolName, tool),
    writeLikePayload: hasWriteLikePayload(toolInput),
    context,
    sandbox,
    violations,
    seen: new WeakSet<object>(),
  });

  return violations;
}

// External-service-only tools dispatch through an existing backend or
// connector confirmation boundary. Their payload strings are not local
// network targets, so only the declared ExternalService effect is validated.
function checkExternalServiceTool(
  toolName: string,
  tool: McpToolPreCheckDefinition | undefined
): SandboxViolation[] {
  const policyViolation = validateDeclaredSideEffectsAreHandled(
    toolName,
    tool,
    [SandboxSideEffect.ExternalService]
  );
  return policyViolation ? [policyViolation] : [];
}

// A connector call is an external-service dispatch, plus a read of every
// local file it names in a file path argument; the client sends those bytes.
function checkConnectorTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool: McpToolPreCheckDefinition | undefined,
  context: SandboxPreCheckContext | undefined,
  sandbox: ReturnType<typeof getSandboxService>
): SandboxViolation[] {
  const fileArguments = connectorToolFileArguments(tool);
  if (fileArguments.length === 0) {
    return checkExternalServiceTool(toolName, tool);
  }
  const policyViolation = validateDeclaredSideEffectsAreHandled(
    toolName,
    tool,
    [SandboxSideEffect.ExternalService, SandboxSideEffect.FilesystemRead]
  );
  if (policyViolation) return [policyViolation];
  return connectorFilePathValues(toolInput, fileArguments).flatMap(
    (filePath) => {
      const violation = sandbox.checkFileAccess(
        resolveFilesystemTarget(filePath, context),
        SandboxOperationType.Read
      );
      return violation ? [violation] : [];
    }
  );
}

function validateDefaultToolPolicy(
  toolName: string,
  tool?: Pick<FactoryTool, 'id' | 'sideEffects'>
): SandboxViolation[] {
  const metadataViolation = validateToolSideEffectMetadata(toolName, tool);
  if (metadataViolation) return [metadataViolation];

  if (!tool?.sideEffects || tool.sideEffects.length === 0) return [];
  const unhandledSideEffect = tool.sideEffects[0];

  return [
    makeToolPolicyViolation({
      toolName,
      sideEffect: unhandledSideEffect,
      message: `Sandbox: tool policy denied for ${toolName}; declared side effect ${unhandledSideEffect} has no sandbox policy handler`,
    }),
  ];
}

/**
 * Pre-check sandbox violations for a tool BEFORE execution.
 *
 * Returns all violations found for the tool's file/network access,
 * allowing the confirmation flow to prompt the user before the tool
 * runs. This eliminates the need for executor-level sandbox guards
 * on file/network tools (Execute domain prompts remain at runtime).
 */
export function checkSandboxViolationsForTool(
  toolName: string,
  toolInput: Record<string, unknown>,
  tool?: McpToolPreCheckDefinition,
  context?: SandboxPreCheckContext
): SandboxViolation[] {
  const sandbox = getSandboxService();
  if (!sandbox.isEnabled()) return [];

  const toolKey = tool?.id ?? toolName;

  if (isMcpToolDefinition(tool)) {
    return checkMcpToolArguments(toolName, toolInput, tool, context, sandbox);
  }

  if (isConnectorToolDefinition(tool)) {
    return checkConnectorTool(toolName, toolInput, tool, context, sandbox);
  }

  // A droid command reaches the outside only through what it declares: a
  // service call, or a write whose path it computes and gates itself through
  // context.requestPermission, so prompting here would prompt twice.
  if (isDroidCommandTool(tool)) {
    const policyViolation = validateDeclaredSideEffectsAreHandled(
      toolName,
      tool,
      [SandboxSideEffect.ExternalService, SandboxSideEffect.FilesystemWrite]
    );
    return policyViolation ? [policyViolation] : [];
  }

  switch (toolKey) {
    case 'Read':
    case 'read-cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead]
      );
      if (policyViolation) return [policyViolation];
      const filePath = toolInput.file_path as string;
      if (!filePath || typeof filePath !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed file_path cannot be dispatched unchecked`,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      if (!path.isAbsolute(filePath)) {
        return [
          failClosedForRejectedRelativePath(
            toolName,
            'file_path',
            filePath,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const v = sandbox.checkFileAccess(filePath, SandboxOperationType.Read);
      if (v) return [v];

      const normalizedPath = normalizeMacScreenshotPath(filePath);
      if (normalizedPath !== filePath) {
        const nv = sandbox.checkFileAccess(
          normalizedPath,
          SandboxOperationType.Read
        );
        if (nv) return [nv];
      }
      return [];
    }

    case 'LS':
    case 'ls-cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead]
      );
      if (policyViolation) return [policyViolation];
      const rawDirPath = toolInput.directory_path;
      if (rawDirPath !== undefined && typeof rawDirPath !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed directory_path cannot be dispatched unchecked`,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const dirPath = rawDirPath;
      const isDot = typeof dirPath === 'string' && dirPath.trim() === '.';
      const cwd = getPreCheckCwd(context);
      if (
        !isDot &&
        dirPath &&
        typeof dirPath === 'string' &&
        !path.isAbsolute(dirPath)
      ) {
        return [
          failClosedForRejectedRelativePath(
            toolName,
            'directory_path',
            dirPath,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const targetPath = isDot || !dirPath ? cwd : dirPath;
      const v = sandbox.checkFileAccess(
        path.resolve(targetPath),
        SandboxOperationType.Read
      );
      return v ? [v] : [];
    }

    case 'Create':
    case 'create-cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemWrite]
      );
      if (policyViolation) return [policyViolation];
      const filePath = toolInput.file_path as string;
      if (!filePath || typeof filePath !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed file_path cannot be dispatched unchecked`
          ),
        ];
      }
      const createTarget = resolveFilesystemTarget(filePath, context);
      const createViolations: SandboxViolation[] = [];
      const createWriteV = sandbox.checkFileAccess(
        createTarget,
        SandboxOperationType.Write
      );
      if (createWriteV) createViolations.push(createWriteV);
      // Overwriting an existing file reads its old content (diff/snapshot) in
      // the executor, so an existing target must also pass the read policy.
      if (fileExistsForReadCheck(createTarget)) {
        const createReadV = sandbox.checkFileAccess(
          createTarget,
          SandboxOperationType.Read
        );
        if (createReadV) createViolations.push(createReadV);
      }
      return createViolations;
    }

    case 'Edit':
    case 'edit-cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead, SandboxSideEffect.FilesystemWrite]
      );
      if (policyViolation) return [policyViolation];
      const filePath = toolInput.file_path as string;
      if (!filePath || typeof filePath !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed file_path cannot be dispatched unchecked`
          ),
        ];
      }
      const targetPath = resolveFilesystemTarget(filePath, context);
      const violations: SandboxViolation[] = [];
      const writeV = sandbox.checkFileAccess(
        targetPath,
        SandboxOperationType.Write
      );
      if (writeV) violations.push(writeV);
      const readV = sandbox.checkFileAccess(
        targetPath,
        SandboxOperationType.Read
      );
      if (readV) violations.push(readV);
      return violations;
    }

    case 'Grep':
    case 'grep-search-cli':
    case 'grep_tool_cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead]
      );
      if (policyViolation) return [policyViolation];
      const rawSearchPath = toolInput.path;
      if (rawSearchPath !== undefined && typeof rawSearchPath !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed path cannot be dispatched unchecked`,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const searchPath = rawSearchPath
        ? resolveFilesystemTarget(rawSearchPath, context)
        : getPreCheckCwd(context);
      const v = sandbox.checkFileAccess(searchPath, SandboxOperationType.Read);
      return v ? [v] : [];
    }

    case 'Glob':
    case 'glob-search-cli':
    case 'glob_tool_cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead]
      );
      if (policyViolation) return [policyViolation];
      const rawFolder = toolInput.folder;
      if (rawFolder !== undefined && typeof rawFolder !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed folder cannot be dispatched unchecked`,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const folder = rawFolder
        ? resolveFilesystemTarget(rawFolder, context)
        : getPreCheckCwd(context);
      const v = sandbox.checkFileAccess(folder, SandboxOperationType.Read);
      return v ? [v] : [];
    }

    case 'FetchUrl':
    case 'fetch_url': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.Network]
      );
      if (policyViolation) return [policyViolation];
      const url = toolInput.url as string;
      if (!url) return [];
      if (!URL.canParse(url)) return [];
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return [];
      }
      const v = sandbox.checkNetworkAccess(url);
      return v ? [v] : [];
    }

    case 'WebSearch':
    case 'web_search':
    case 'web-search': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.Network]
      );
      if (policyViolation) return [policyViolation];
      const query = toolInput.query;
      if (!query || typeof query !== 'string') return [];
      const v = sandbox.checkNetworkAccess(MEDIATED_WEB_SEARCH_SCOPE_URL);
      return v ? [v] : [];
    }

    case 'SlackPostFile':
    case 'slack_post_file': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead, SandboxSideEffect.ExternalService]
      );
      if (policyViolation) return [policyViolation];
      const filePath = toolInput.filePath;
      if (typeof filePath !== 'string' || filePath.length === 0) {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed filePath cannot be dispatched unchecked`,
            SandboxSideEffect.FilesystemRead
          ),
        ];
      }
      const targetPath = resolveFilesystemTarget(filePath, context);
      const violation = sandbox.checkFileAccess(
        targetPath,
        SandboxOperationType.Read
      );
      return violation ? [violation] : [];
    }

    case 'SlackPostMessage':
    case 'slack_post_message':
    case 'SlackListChannels':
    case 'slack_list_channels':
    case 'SlackCreateOrUpdateCodeChannel':
    case 'slack_create_or_update_code_channel':
    case 'SlackArchiveCodeChannel':
    case 'slack_archive_code_channel': {
      return checkExternalServiceTool(toolName, tool);
    }

    // Mission tools only talk to the Factory backend about other sessions
    // and the workstream's pull requests.
    case TOOL_LLM_ID_SPAWN_AGENT:
    case 'spawn-agent':
    case TOOL_LLM_ID_LIST_AGENTS:
    case 'list-agents':
    case TOOL_LLM_ID_SEND_MESSAGE:
    case 'send-message':
    case TOOL_LLM_ID_INTERRUPT_AGENT:
    case 'interrupt-agent':
    case TOOL_LLM_ID_RENAME_AGENT:
    case 'rename-agent':
    case TOOL_LLM_ID_ARCHIVE_AGENT:
    case 'archive-agent':
    case TOOL_LLM_ID_SET_PR_AUTOFIX:
    case 'set-pr-autofix':
    case TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX:
    case 'set-workstream-pr-autofix':
    case TOOL_LLM_ID_CREATE_TASK:
    case 'create-task':
    case TOOL_LLM_ID_READ_TASK:
    case 'read-task':
    case TOOL_LLM_ID_LIST_TASKS:
    case 'list-tasks':
    case TOOL_LLM_ID_UPDATE_TASK:
    case 'update-task':
    case TOOL_LLM_ID_DELETE_TASK:
    case 'delete-task':
    case DROID_TOOL_NAMES.ListSessions:
    case 'list-sessions':
    case DROID_TOOL_NAMES.ViewSession:
    case 'view-session':
    case TOOL_LLM_ID_START_SESSION:
    case 'start-session':
    case TOOL_LLM_ID_START_WORKSTREAM:
    case 'start-workstream':
    case DROID_TOOL_NAMES.MessageSession:
    case 'message-session':
    case DROID_TOOL_NAMES.AnswerPrompt:
    case 'answer-prompt':
    case DROID_TOOL_NAMES.Watch:
    case 'watch':
    case DROID_TOOL_NAMES.Unwatch:
    case 'unwatch': {
      return checkExternalServiceTool(toolName, tool);
    }

    // Automation tools only talk to the Factory backend; the run they start
    // executes on the automation's own computer, not in this sandbox.
    case 'CreateAutomation':
    case 'automation-create-cli':
    case 'ListAutomations':
    case 'automation-list-cli':
    case 'ReadAutomation':
    case 'automation-read-cli':
    case 'EditAutomation':
    case 'automation-edit-cli':
    case 'DeleteAutomation':
    case 'automation-delete-cli':
    case 'RunAutomation':
    case 'automation-run-cli':
    case 'ReadAutomationFiles':
    case 'automation-files-read-cli':
    case 'EditAutomationFiles':
    case 'automation-files-edit-cli':
    case 'SetAutomationRunOutcome':
    case 'automation-run-outcome-set-cli': {
      return checkExternalServiceTool(toolName, tool);
    }

    case 'ApplyPatch':
    case 'apply-patch-cli': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead, SandboxSideEffect.FilesystemWrite]
      );
      if (policyViolation) return [policyViolation];
      const patchInput = toolInput.input as string;
      if (!patchInput || typeof patchInput !== 'string') {
        return [
          makeMalformedFilesystemToolViolation(
            toolName,
            `Sandbox: tool policy denied for ${toolName}; malformed patch input cannot be dispatched unchecked`
          ),
        ];
      }
      const parsedTargets = parseApplyPatchTargets(
        toolName,
        patchInput,
        context
      );
      if (!parsedTargets.ok) return [parsedTargets.violation];
      const violations: SandboxViolation[] = [];
      for (const target of parsedTargets.targets) {
        for (const operation of target.operations) {
          addUniqueMcpViolation(
            violations,
            sandbox.checkFileAccess(target.path, operation)
          );
        }
      }
      return violations;
    }

    case 'ExitSpecMode':
    case 'exit-spec-mode': {
      // Metadata-only: the spec write target is computed from the plan/title
      // inside the executor, which owns the single sandbox prompt via
      // enforceSandboxFileAccess.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemWrite]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'Execute':
    case 'execute-cli':
    case 'Script':
    case 'script-cli':
    case 'Task':
    case 'task-cli': {
      const metadataViolation = validateToolSideEffectMetadata(toolName, tool);
      if (metadataViolation) return [metadataViolation];
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.Process]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'WaitForScript':
    case 'wait-for-script-cli':
    case 'TaskStop':
    case 'task-stop-cli': {
      // Metadata-only lifecycle controls: these inspect or interrupt a process
      // already launched through a sandboxed Script/Task execution.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.Process]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'Skill':
    case 'skill': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case searchSessionsCliTool.llmId:
    case searchSessionsCliTool.id: {
      // Reads the CLI's own session store, which no caller-supplied path
      // names, and reaches the network only through Factory-mediated calls:
      // the cloud session search.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemRead, SandboxSideEffect.Network]
      );
      if (policyViolation) return [policyViolation];
      return checkSessionSearchSandboxPolicy(sandbox, (message) =>
        makeToolPolicyViolation({
          toolName,
          sideEffect: SandboxSideEffect.FilesystemRead,
          message,
        })
      );
    }

    case readSessionCliTool.llmId:
    case readSessionCliTool.id: {
      // Reads only the backend's synced copy, never the local session store,
      // so filesystem read-denies on that store do not apply here. The
      // network check shares session search's mediated scope.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.Network]
      );
      if (policyViolation) return [policyViolation];
      const v = sandbox.checkNetworkAccess(SESSION_HISTORY_NETWORK_SCOPE_URL);
      return v ? [v] : [];
    }

    case 'TaskOutput':
    case 'task-output-cli':
    case 'UpgradeSessionModel':
    case 'upgrade-session-model-cli': {
      // Metadata-only: these only mutate internal session settings/state via
      // services; there is no caller-supplied path to probe.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.PersistentSettings]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'StartMissionRun':
    case 'start-mission-run': {
      // Filesystem reads/writes target the mission dir and are enforced at
      // runtime by the executor (enforceSandboxFileAccess); the concrete path
      // is not known at precheck time.
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [
          SandboxSideEffect.Process,
          SandboxSideEffect.FilesystemWrite,
          SandboxSideEffect.FilesystemRead,
        ]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'EndFeatureRun':
    case 'end-feature-run': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemWrite, SandboxSideEffect.FilesystemRead]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'ProposeMission':
    case 'propose-mission': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemWrite, SandboxSideEffect.FilesystemRead]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case TOOL_LLM_ID_REQUEST_ATTENTION:
    case requestAttentionTool.id: {
      // A Prem folder is read through the Factory backend. A local folder's
      // file path is known only once the executor resolves the folder, so the
      // executor checks that read (enforceSandboxFileAccess).
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.ExternalService, SandboxSideEffect.FilesystemRead]
      );
      return policyViolation ? [policyViolation] : [];
    }

    case 'DismissHandoffItems':
    case 'dismiss-handoff-items': {
      const policyViolation = validateDeclaredSideEffectsAreHandled(
        toolName,
        tool,
        [SandboxSideEffect.FilesystemWrite, SandboxSideEffect.FilesystemRead]
      );
      return policyViolation ? [policyViolation] : [];
    }

    default:
      return validateDefaultToolPolicy(toolName, tool);
  }
}
