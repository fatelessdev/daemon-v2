/* eslint-disable import/order */
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import { z } from 'zod';
import type {
  PromptRequest,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
} from '@agentclientprotocol/sdk';
import {
  Base64ImageSourceSchema,
  type Base64ImageSource,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  readCliSchema,
  createCliSchema,
  editCliSchema,
  lsCliSchema,
  grepSearchCliToolSchema,
  executeCliWithBackgroundSchema,
} from '@factory/droid-core/tools/definitions/cli/schema';
import {
  skillTool,
  taskOutputCliTool,
  toolSearchCliTool,
} from '@factory/droid-core/tools/definitions/cli';
import type { TodoItem } from '@factory/droid-core/tools/definitions/todo';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_TASK,
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { connectorDisplayName } from '@factory/utils/connectors';
import { buildSubagentSessionTitle } from '@factory/utils/session';
import { todoWriteInputSchema } from '@factory/utils/todo';
import { getConnectorToolCallSummary } from '@factory/utils/toolCallSummary';
import { logWarn } from '@factory/logging';
import type { SessionUpdateMetadataSchema } from '@/acp/protocol/schemas';
import { getToolKind } from '@/acp/tools/utils';
import {
  getFileChangeToolLabel,
  getPatchHunks,
} from '@/components/tools/file-change/utils';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';
import { MCP_TOOL_NAME_SEPARATOR } from '@/tools/executors/client/connectors/constants';
import { parseToolSearchSelectNames } from '@/tools/executors/client/tool-search-cli';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { parseTodosInput } from '@/utils/todo-utils';
import {
  getBuiltInNetworkToolInputPreview,
  getDisplayNameForTool,
} from '@/utils/tool-display';
/* eslint-enable import/order */

// Display partial or historical tool calls without trusting unknown fields.
// A malformed field must not hide other valid fields or affect execution.
const ToolDisplayInputSchema = z
  .object({
    file_path: readCliSchema.shape.file_path.optional().catch(undefined),
    directory_path: lsCliSchema.shape.directory_path.catch(undefined),
    path: grepSearchCliToolSchema.shape.path.catch(undefined),
    pattern: grepSearchCliToolSchema.shape.pattern.optional().catch(undefined),
    content: createCliSchema.shape.content.optional().catch(undefined),
    old_str: editCliSchema.shape.old_str.optional().catch(undefined),
    new_str: editCliSchema.shape.new_str.optional().catch(undefined),
    command: executeCliWithBackgroundSchema.shape.command
      .optional()
      .catch(undefined),
    riskLevel: executeCliWithBackgroundSchema.shape.riskLevel
      .removeDefault()
      .optional()
      .catch(undefined),
    // Read truncates fractional offsets and limits; display the lines it reads.
    offset: z
      .number()
      .transform(Math.trunc)
      .pipe(z.number().int())
      .optional()
      .catch(undefined),
    limit: z
      .number()
      .transform(Math.trunc)
      .pipe(z.number().int().positive())
      .optional()
      .catch(undefined),
    folder: z.string().optional().catch(undefined),
    plan: z.string().optional().catch(undefined),
    description: z.string().optional().catch(undefined),
    subagent_type: z.string().optional().catch(undefined),
    skill: z.string().optional().catch(undefined),
    query: z.string().optional().catch(undefined),
    block: z.boolean().optional().catch(undefined),
    patterns: z
      .union([z.string(), z.array(z.unknown())])
      .optional()
      .catch(undefined),
  })
  .catch({});
type ToolDisplayInput = z.infer<typeof ToolDisplayInputSchema>;

function formatResourceLink(uri: string): string {
  try {
    if (uri.startsWith('file://')) {
      const name = uri.split('/').pop();
      return name ? `[@${name}](${uri})` : uri;
    }
    if (uri.startsWith('zed://')) {
      const [, name] = /zed:\/\/[^/]+\/(.+)$/.exec(uri) ?? [];
      return name ? `[@${name}](${uri})` : uri;
    }
  } catch (error) {
    logWarn('[Daemon] Failed to format ACP resource link', {
      error: error instanceof Error ? error.message : String(error),
      url: uri,
    });
  }
  return uri;
}

export function formatPromptForExec(prompt: PromptRequest): string {
  const primary: string[] = [];
  const contextual: string[] = [];

  for (const chunk of prompt.prompt) {
    switch (chunk.type) {
      case 'text':
        primary.push(chunk.text);
        break;
      case 'resource_link':
        primary.push(formatResourceLink(chunk.uri));
        break;
      case 'resource': {
        const link = formatResourceLink(chunk.resource.uri);
        primary.push(link);
        if ('text' in chunk.resource && chunk.resource.text) {
          contextual.push(
            `<context ref="${chunk.resource.uri}">\n${chunk.resource.text}\n</context>`
          );
        } else if ('blob' in chunk.resource) {
          const image = Base64ImageSourceSchema.safeParse({
            type: 'base64',
            data: chunk.resource.blob,
            mediaType: chunk.resource.mimeType,
          });
          if (image.success) {
            contextual.push(`[Embedded image (${image.data.mediaType})]`);
          } else {
            const bytes = Buffer.from(chunk.resource.blob, 'base64');
            const text = isUtf8(bytes) && !bytes.includes(0);
            const encoding = text ? '' : ' encoding="base64"';
            const mimeType =
              chunk.resource.mimeType ?? 'application/octet-stream';
            contextual.push(
              `<context ref="${chunk.resource.uri}" mimeType="${mimeType}"${encoding}>\n${text ? bytes.toString('utf8') : chunk.resource.blob}\n</context>`
            );
          }
        }
        break;
      }
      default:
        break;
    }
  }

  if (contextual.length > 0) {
    primary.push(contextual.join('\n'));
  }

  // Client-supplied free-form content: strip system reminder/notification
  // wrappers the same way the TUI does for raw input, so an ACP client cannot
  // forge a block the transcript reminder scans would treat as internal state.
  return escapeUserMessageSystemTags(primary.join('\n').trim());
}

export function extractImagesFromPrompt(
  prompt: PromptRequest
): Base64ImageSource[] {
  const images: Base64ImageSource[] = [];

  for (const chunk of prompt.prompt) {
    const source =
      chunk.type === 'image'
        ? { data: chunk.data, mimeType: chunk.mimeType }
        : chunk.type === 'resource' && 'blob' in chunk.resource
          ? { data: chunk.resource.blob, mimeType: chunk.resource.mimeType }
          : undefined;
    if (source?.data && source.mimeType) {
      const image = Base64ImageSourceSchema.safeParse({
        type: 'base64',
        data: source.data,
        mediaType: source.mimeType,
      });
      if (image.success) {
        images.push(image.data);
      } else if (
        chunk.type === 'image' ||
        source.mimeType.startsWith('image/')
      ) {
        logWarn('[Daemon] ACP skipping image with unsupported mime type', {
          type: source.mimeType,
        });
      }
    }
  }

  return images;
}

function buildFilePathContentBlock(input: ToolDisplayInput): ToolCallContent {
  const filePath = input.file_path ?? 'unknown';
  return {
    type: 'content',
    content: {
      type: 'text',
      text: filePath,
    },
  };
}

function buildDirectoryContentBlock(input: ToolDisplayInput): ToolCallContent {
  const dirPath = input.directory_path ?? input.path ?? 'current directory';
  return {
    type: 'content',
    content: {
      type: 'text',
      text: dirPath === '.' ? 'current directory' : dirPath,
    },
  };
}

function buildPatternContentBlock(input: ToolDisplayInput): ToolCallContent {
  const pattern = input.pattern ?? '';
  const searchPath = input.path;
  const text = searchPath ? `${pattern} in ${searchPath}` : pattern;
  return {
    type: 'content',
    content: {
      type: 'text',
      text,
    },
  };
}

export function parseTodoParams(
  input: Record<string, unknown>
): TodoItem[] | undefined {
  if (!input || !('todos' in input)) {
    return undefined;
  }

  const parsed = todoWriteInputSchema.safeParse(input);
  if (!parsed.success) {
    return undefined;
  }

  const todos = parseTodosInput(parsed.data);

  return todos.length > 0 ? todos : undefined;
}

export function mapTodoPriority(priority: unknown): 'low' | 'medium' | 'high' {
  if (typeof priority !== 'string') return 'medium';
  const p = priority.toLowerCase();
  if (p === 'low' || p === 'high') return p;
  return 'medium';
}

export function mapTodoStatus(
  status: unknown
): 'pending' | 'in_progress' | 'completed' {
  if (typeof status !== 'string') return 'pending';
  const s = status.toLowerCase();
  if (s === 'in_progress') return 'in_progress';
  if (s === 'completed') return 'completed';
  return 'pending';
}

export function buildToolInputContent(
  name: string,
  input: Record<string, unknown>
): ToolCallContent[] | undefined {
  if (!input || Object.keys(input).length === 0) {
    return undefined;
  }

  const display = ToolDisplayInputSchema.parse(input);

  if (name === 'ExitSpecMode') {
    const plan = display.plan;
    if (plan) {
      return [
        {
          type: 'content',
          content: {
            type: 'text',
            text: plan,
          },
        },
      ];
    }
    return undefined;
  }

  if (name === 'TodoWrite') {
    const todos = parseTodoParams(input);
    if (todos?.length) {
      // Show a summary of todo items
      const summary = todos
        .map(
          (todo) => `${todo.status === 'completed' ? '✓' : '○'} ${todo.content}`
        )
        .join('\n');
      return [
        {
          type: 'content',
          content: {
            type: 'text',
            text: summary,
          },
        },
      ];
    }
    return undefined;
  }

  if (name === 'Read') {
    return [buildFilePathContentBlock(display)];
  }

  if (name === 'Create') {
    // Show diff for new file
    const filePath = display.file_path;
    const content = display.content;

    if (filePath && content) {
      return [
        {
          type: 'diff',
          path: filePath,
          oldText: null, // null indicates new file
          newText: content,
        },
      ];
    }
    return undefined;
  }

  if (name === 'Edit') {
    // Show diff for edited file
    const filePath = display.file_path;
    const oldStr = display.old_str;
    const newStr = display.new_str;

    if (filePath && oldStr !== undefined && newStr !== undefined) {
      return [
        {
          type: 'diff',
          path: filePath,
          oldText: oldStr, // Show the replaced text
          newText: newStr, // Show the new text
        },
      ];
    }
    return undefined;
  }

  if (name === 'LS') {
    return [buildDirectoryContentBlock(display)];
  }

  if (name === 'Grep') {
    return [buildPatternContentBlock(display)];
  }

  if (name === 'Execute') {
    // Show command description if provided, otherwise show nothing
    // (the command itself will be in the title)
    if (display.description) {
      return [
        {
          type: 'content',
          content: {
            type: 'text',
            text: display.description,
          },
        },
      ];
    }
    return undefined; // Don't show raw input JSON
  }

  // For unhandled tools, don't show raw JSON - let the title be descriptive
  return undefined;
}

export function buildToolResultContent(
  name: string | undefined,
  text?: string
): ToolCallContent[] | undefined {
  if (!text) {
    return undefined;
  }

  // Suppress output for successful Create/Edit operations
  // The diff is already shown in the tool call content
  if (name === 'Create' || name === 'Edit') {
    return undefined;
  }

  if (name === 'TodoWrite') {
    return [
      {
        type: 'content',
        content: {
          type: 'text',
          text,
        },
      },
    ];
  }

  return [
    {
      type: 'content',
      content: {
        type: 'text',
        text,
      },
    },
  ];
}

/** Plain text on one line: clients render only a tool title's first line. */
function toTitleText(text: string): string {
  // Split and trim instead of a /\s*\n\s*/ replace, which backtracks
  // quadratically over long runs of spaces.
  return text
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

/** Paths inside the session directory read better relative to it. */
function displayPath(filePath: string, cwd: string | undefined): string {
  if (!cwd || !path.isAbsolute(filePath)) return filePath;
  const relative = path.relative(cwd, filePath);
  if (!relative) return '.';
  return relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
    ? filePath
    : relative;
}

/** ACP locations are absolute; relative paths resolve against the session. */
function absolutePath(
  filePath: string,
  cwd: string | undefined
): string | undefined {
  if (path.isAbsolute(filePath)) return filePath;
  return cwd ? path.resolve(cwd, filePath) : undefined;
}

/** "list_pull_requests" -> "List pull requests" */
function humanizeToolName(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** LS lists the session directory when its path is omitted, empty, or ".". */
function listedDirectory(display: ToolDisplayInput): string | undefined {
  const directory = display.directory_path ?? display.path;
  const trimmed = directory?.trim();
  return trimmed && trimmed !== '.' ? directory : undefined;
}

function globPatterns(display: ToolDisplayInput): string[] {
  const raw = display.patterns;
  if (typeof raw === 'string') return raw ? [raw] : [];
  return (raw ?? []).filter(
    (pattern): pattern is string =>
      typeof pattern === 'string' && pattern.length > 0
  );
}

/**
 * Files a file-change call touches, in patch order, without duplicates. Paths
 * are verbatim so locations open the real file; titles sanitize them.
 */
function fileChangePaths(
  toolName: string,
  input: Record<string, unknown>,
  display: ToolDisplayInput
): string[] {
  if (toolName !== TOOL_LLM_ID_APPLY_PATCH) {
    return display.file_path?.trim() ? [display.file_path] : [];
  }
  const paths = getPatchHunks(input).flatMap((hunk) => [
    hunk.filePath,
    hunk.moveTo,
  ]);
  return [...new Set(paths.filter((entry): entry is string => Boolean(entry)))];
}

function readRange(display: ToolDisplayInput): string {
  const { offset, limit } = display;
  if (offset === undefined && limit === undefined) return '';
  // A negative offset counts back from the end of the file, so its absolute
  // lines are unknown here.
  if (offset !== undefined && offset < 0) return '';
  const start = Math.max(offset ?? 1, 1);
  return limit === undefined
    ? ` (from L${start})`
    : ` (L${start}–L${start + limit - 1})`;
}

/** The MCP server or connected app that provides a tool, if not built in. */
function parseToolSource(
  toolName: string
): z.infer<typeof SessionUpdateMetadataSchema>['factory'] {
  const separator = toolName.indexOf(MCP_TOOL_NAME_SEPARATOR);
  const toolStart = separator + MCP_TOOL_NAME_SEPARATOR.length;
  if (separator > 0 && toolName.length > toolStart) {
    return {
      source: 'mcp',
      server: toolName.slice(0, separator),
      tool: toolName.slice(toolStart),
    };
  }
  const connector = parseConnectorToolName(toolName);
  return connector
    ? { source: 'connector', server: connector.app, tool: connector.capability }
    : undefined;
}

/**
 * TaskOutput waits for a background Task unless block is false, when it only
 * checks progress. The task title names the subagent it reads, when known.
 */
export function generateTaskOutputTitle(
  input: Record<string, unknown>,
  taskTitle?: string
): string {
  const display = ToolDisplayInputSchema.parse(input);
  const task = (taskTitle && toTitleText(taskTitle)) || 'task';
  return `${display.block === false ? 'Check' : 'Wait for'} ${task}`;
}

function describeTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string | undefined
): string | undefined {
  const display = ToolDisplayInputSchema.parse(input);
  const shown = (filePath: string) => displayPath(filePath, cwd);
  switch (toolName) {
    case TOOL_LLM_ID_EXIT_SPEC_MODE:
      return 'Approve Spec';
    case TOOL_LLM_ID_EXECUTE:
      return display.command;
    case TOOL_LLM_ID_READ:
      return display.file_path?.trim()
        ? `Read ${shown(display.file_path)}${readRange(display)}`
        : undefined;
    case TOOL_LLM_ID_CREATE:
    case TOOL_LLM_ID_EDIT:
    case TOOL_LLM_ID_APPLY_PATCH: {
      const label = getFileChangeToolLabel({ toolName, input }) ?? 'Edit';
      const paths = fileChangePaths(toolName, input, display);
      return paths.length > 0
        ? `${label} ${paths.map((entry) => sanitizeTerminalDisplayText(shown(entry))).join(', ')}`
        : label;
    }
    case TOOL_LLM_ID_GREP:
      if (display.pattern === undefined) return undefined;
      return display.path
        ? `Search "${display.pattern}" in ${shown(display.path)}`
        : `Search "${display.pattern}"`;
    case TOOL_LLM_ID_GLOB: {
      const patterns = globPatterns(display);
      if (patterns.length === 0) return undefined;
      return display.folder
        ? `Find ${patterns.join(', ')} in ${shown(display.folder)}`
        : `Find ${patterns.join(', ')}`;
    }
    case TOOL_LLM_ID_LS: {
      const directory = listedDirectory(display);
      return directory ? `List ${shown(directory)}` : 'List directory';
    }
    case TOOL_LLM_ID_FETCH_URL: {
      const url = getBuiltInNetworkToolInputPreview(toolName, input);
      return url ? `Fetch ${url}` : undefined;
    }
    case TOOL_LLM_ID_WEB_SEARCH: {
      const query = getBuiltInNetworkToolInputPreview(toolName, input);
      return query ? `Search web: "${query}"` : undefined;
    }
    case TOOL_LLM_ID_TASK: {
      const description = display.description?.trim()
        ? display.description
        : undefined;
      if (!display.subagent_type?.trim()) return description;
      // The same title the subagent's own session gets.
      return buildSubagentSessionTitle({
        subagentType: display.subagent_type,
        taskTitle: description,
      });
    }
    case taskOutputCliTool.llmId:
      return generateTaskOutputTitle(input);
    case TOOL_LLM_ID_TODO_WRITE:
      return 'Update plan';
    case skillTool.llmId:
      return display.skill ? `Load skill: ${display.skill}` : undefined;
    case toolSearchCliTool.llmId: {
      const query = display.query?.trim();
      if (!query) return undefined;
      // "select:a,b" loads tools by exact name; show only the names.
      const selected = parseToolSearchSelectNames(query) ?? [];
      return `Search tools: ${selected.length > 0 ? selected.join(', ') : query}`;
    }
    default:
      break;
  }

  const source = parseToolSource(toolName);
  if (source?.source === 'mcp') {
    return `${source.server}: ${humanizeToolName(source.tool)}`;
  }
  if (source?.source === 'connector') {
    const summary = getConnectorToolCallSummary(input);
    return `${connectorDisplayName(source.server)}: ${summary ?? humanizeToolName(source.tool)}`;
  }
  return undefined;
}

/**
 * One plain-text line naming the action and its target, like the titles of
 * other ACP agents. The full input stays in rawInput and content.
 */
export function generateToolTitle(
  toolName: string,
  input: Record<string, unknown>,
  cwd?: string
): string {
  const title = describeTool(toolName, input ?? {}, cwd);
  return (
    (title && toTitleText(title)) ||
    (parseToolSource(toolName) ? toolName : getDisplayNameForTool(toolName))
  );
}

export function buildToolLocations(
  name: string,
  input: Record<string, unknown>,
  cwd?: string
): ToolCallLocation[] | undefined {
  const display = ToolDisplayInputSchema.parse(input);
  let paths: string[] = [];
  switch (name) {
    case TOOL_LLM_ID_READ: {
      const filePath = display.file_path?.trim()
        ? absolutePath(display.file_path, cwd)
        : undefined;
      if (!filePath) return undefined;
      // The ACP schema does not define the line base. Like claude-agent-acp
      // and gemini-cli, send Read's 1-based offset; Zed reads line as a
      // 0-based row, so it opens one line low there.
      return [
        {
          path: filePath,
          ...(display.offset !== undefined &&
            display.offset >= 0 && {
              line: Math.max(display.offset, 1),
            }),
        },
      ];
    }
    case TOOL_LLM_ID_CREATE:
    case TOOL_LLM_ID_EDIT:
    case TOOL_LLM_ID_APPLY_PATCH:
      paths = fileChangePaths(name, input ?? {}, display);
      break;
    // Like their executors, Grep and Glob search the session directory when
    // the path is omitted or empty.
    case TOOL_LLM_ID_GREP: {
      const directory = display.path || cwd;
      paths = directory ? [directory] : [];
      break;
    }
    case TOOL_LLM_ID_GLOB: {
      const directory = display.folder || cwd;
      paths = directory ? [directory] : [];
      break;
    }
    case TOOL_LLM_ID_LS: {
      const directory = listedDirectory(display) ?? cwd;
      paths = directory ? [directory] : [];
      break;
    }
    default:
      return undefined;
  }
  const locations = paths.flatMap((entry) => {
    const resolved = absolutePath(entry, cwd);
    return resolved ? [{ path: resolved }] : [];
  });
  return locations.length > 0 ? locations : undefined;
}

/**
 * Tool card fields shared by tool_call updates and permission requests, so a
 * permission prompt matches the row it refers to. MCP and connector tools
 * carry their provider in _meta instead of a title prefix.
 */
export function buildToolCallFields(
  name: string,
  input: Record<string, unknown>,
  cwd?: string
): Pick<ToolCall, 'title' | 'kind' | 'locations' | '_meta'> {
  const source = parseToolSource(name);
  return {
    title: generateToolTitle(name, input, cwd),
    kind: getToolKind(name),
    locations: buildToolLocations(name, input, cwd),
    ...(source && { _meta: { factory: source } }),
  };
}
