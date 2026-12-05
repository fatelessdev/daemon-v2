import { ToolSchema } from '@modelcontextprotocol/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ListToolsResultSchema,
  CallToolResultSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import { JETBRAINS_IDE_NOT_CONNECTED_MESSAGE } from '@factory/common/cli';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { IdeFileInfo, IdeSelection } from '@/hooks/types';
import type { McpTool } from '@/mcp/schema';
import type { IdeToolCallResult } from '@/services/types';

interface JetBrainsIdeClientOptions {
  onActiveFileChange?: (file: IdeFileInfo, selection: IdeSelection) => void;
  onOpenFilesChange?: (files: IdeFileInfo[]) => void;
}

const ActiveFileNotificationSchema = z.object({
  method: z.literal('notifications/activeFile'),
  params: z.object({
    path: z.string(),
    fileName: z.string(),
    isDirty: z.boolean(),
    lineCount: z.number(),
    selection: z.object({
      startLine: z.number(),
      startCharacter: z.number(),
      endLine: z.number(),
      endCharacter: z.number(),
      selectedText: z.string(),
    }),
  }),
});

const OpenFilesNotificationSchema = z.object({
  method: z.literal('notifications/openFiles'),
  params: z.object({
    files: z.array(
      z.object({
        path: z.string(),
        fileName: z.string(),
        isDirty: z.boolean(),
        languageId: z.string(),
      })
    ),
  }),
});

type ActiveFileNotification = z.infer<typeof ActiveFileNotificationSchema>;
type OpenFilesNotification = z.infer<typeof OpenFilesNotificationSchema>;

/** Whether an editor reply body is `{ "success": true }`; any other body, JSON or not, is a failure. */
function reportsSuccess(text: string): boolean {
  try {
    const reply: unknown = JSON.parse(text);
    return (
      typeof reply === 'object' &&
      reply !== null &&
      Reflect.get(reply, 'success') === true
    );
  } catch {
    return false;
  }
}

export class JetBrainsIdeClient {
  private client: Client | null = null;

  private transport: StreamableHTTPClientTransport | null = null;

  private connected = false;

  private options: JetBrainsIdeClientOptions;

  private availableTools: McpTool[] = [];

  constructor(options: JetBrainsIdeClientOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    const port = process.env.FACTORY_JETBRAINS_MCP_PORT;
    if (!port) {
      throw new MetaError(
        'FACTORY_JETBRAINS_MCP_PORT environment variable not set',
        { key: 'FACTORY_JETBRAINS_MCP_PORT' }
      );
    }

    // Add a small delay to ensure server is fully ready
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });

    const serverUrl = `http://localhost:${port}/mcp`;

    // Create transport - let SDK handle session management
    this.transport = new StreamableHTTPClientTransport(new URL(serverUrl));

    // Set up transport error handling
    this.transport.onerror = (error) => {
      logException(error, '[JetBrains IDE Client] Transport error');
    };

    this.transport.onclose = () => {
      this.connected = false;
    };

    this.client = new Client(
      { name: 'factory-cli-jetbrains-client', version: '1.0.0' },
      { capabilities: {} }
    );

    this.client.onerror = (error) => {
      logException(error, '[JetBrains IDE Client] Client error');
    };

    this.setupNotificationHandlers();

    await this.client.connect(this.transport);

    this.connected = true;

    // Discover available tools
    await this.discoverTools();
  }

  private async discoverTools(): Promise<void> {
    if (!this.client || !this.connected) {
      return;
    }

    try {
      const response = await this.client.request(
        { method: 'tools/list' },
        ListToolsResultSchema
      );
      // Re-parsed as plain data into the shape the MCP tool pipeline uses;
      // no SDK object crosses from this client.
      this.availableTools = ToolSchema.array().parse(response.tools ?? []);
    } catch (error) {
      logException(error, '[JetBrains IDE Client] Failed to discover tools');
      this.availableTools = [];
    }
  }

  private setupNotificationHandlers(): void {
    if (!this.client) {
      return;
    }

    // Handle active file changes
    this.client.setNotificationHandler(
      ActiveFileNotificationSchema,
      (notification: ActiveFileNotification) => {
        try {
          const { params } = notification;
          const fileInfo: IdeFileInfo = {
            path: params.path,
            fileName: params.fileName,
            isDirty: params.isDirty,
            languageId: '', // JetBrains doesn't provide languageId in this notification
          };
          const selection: IdeSelection = {
            startLine: params.selection.startLine,
            startCharacter: params.selection.startCharacter,
            endLine: params.selection.endLine,
            endCharacter: params.selection.endCharacter,
            selectedText: params.selection.selectedText,
          };
          this.options.onActiveFileChange?.(fileInfo, selection);
        } catch (error) {
          logException(
            error,
            '[JetBrains IDE Client] Error handling active file notification'
          );
        }
      }
    );

    // Handle open files changes
    this.client.setNotificationHandler(
      OpenFilesNotificationSchema,
      (notification: OpenFilesNotification) => {
        try {
          const { params } = notification;
          const files: IdeFileInfo[] = params.files.map((f) => ({
            path: f.path,
            fileName: f.fileName,
            isDirty: f.isDirty,
            languageId: f.languageId,
          }));
          this.options.onOpenFilesChange?.(files);
        } catch (error) {
          logException(
            error,
            '[JetBrains IDE Client] Error handling open files notification'
          );
        }
      }
    );
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
    if (this.transport) {
      await this.transport.close();
      this.transport = null;
    }
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getAvailableTools(): McpTool[] {
    return this.availableTools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<IdeToolCallResult> {
    if (!this.client || !this.connected) {
      throw new MetaError(JETBRAINS_IDE_NOT_CONNECTED_MESSAGE, {
        type: 'callTool',
        toolName: name,
      });
    }

    const response = await this.client.request(
      {
        method: 'tools/call',
        params: {
          name,
          arguments: args,
        },
      },
      CallToolResultSchema
    );

    const firstContent = response.content?.[0];
    return {
      text:
        firstContent?.type === 'text'
          ? firstContent.text
          : JSON.stringify(response),
      isError: response.isError === true,
    };
  }

  /**
   * The editor reports a diff request's outcome in its reply body
   * (`{ success: boolean }`), not through `isError`, so a request it could not
   * carry out resolves unless that body is read.
   */
  private async callDiffTool(
    name: 'openDiff' | 'closeDiff',
    args: Record<string, unknown>
  ): Promise<void> {
    const { text, isError } = await this.callTool(name, args);
    if (isError || !reportsSuccess(text)) {
      throw new MetaError('JetBrains IDE did not complete the diff request', {
        toolName: name,
      });
    }
  }

  async openDiff(filePath: string, newContent: string): Promise<void> {
    await this.callDiffTool('openDiff', { filePath, newContent });
  }

  async closeDiff(filePath: string): Promise<void> {
    await this.callDiffTool('closeDiff', { filePath });
  }
}
