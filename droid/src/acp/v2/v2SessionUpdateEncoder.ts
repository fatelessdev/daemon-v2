import type { AcpSessionUpdateEvent } from '@/acp/protocol/types';
import {
  toV2AvailableCommands,
  toV2SessionConfigOptions,
} from '@/acp/v2/session';
import { generateUUID } from '@/utils/uuid';

import type { SessionUpdate as V2SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';

/**
 * Synchronous ACP v2 wire encoder. Folds protocol-neutral
 * `AcpSessionUpdateEvent` facts into ACP v2 `SessionUpdate` frames without
 * owning transport delivery or open-session gating.
 *
 * Encodes v2 message entities (`user_message`, `agent_message`,
 * `agent_thought`, `agent_message_chunk`, `agent_thought_chunk`), empty-upsert
 * retraction (replacing v1's `_factory/message_retracted`),
 * `config_option_update`, `available_commands_update`, `session_info_update`,
 * and `usage_update` (with `cost` in `'FSC'`, Factory Standard Credits).
 * ACP v2 removed `current_mode_update` (autonomy changes travel in
 * `config_option_update`), so `session_settings.currentModeId` is
 * intentionally omitted. Tool, terminal, plan, notice, and subagent updates
 * are encoded by subsequent ACP v2 PRs.
 */
export class AcpV2SessionUpdateEncoder {
  /**
   * Whether a previous `usage_update` carried a non-null `cost`. In ACP v2,
   * omitting `cost` leaves the previous value intact while `cost: null` clears
   * it, so transitioning from visible to hidden credits must emit `cost: null`.
   */
  private hasReportedCost = false;

  encode(event: AcpSessionUpdateEvent): V2SessionUpdate[] {
    switch (event.type) {
      case 'agent_chunk': {
        // Standalone agent text (such as refusal or error messages) carries no
        // transcript message id; assign a fresh id and emit a complete upsert.
        if (event.messageId === undefined) {
          const messageId = generateUUID();
          const content = [{ type: 'text' as const, text: event.text }];
          return [
            event.kind === 'thought'
              ? { sessionUpdate: 'agent_thought', messageId, content }
              : { sessionUpdate: 'agent_message', messageId, content },
          ];
        }
        const content = { type: 'text' as const, text: event.text };
        return [
          event.kind === 'thought'
            ? {
                sessionUpdate: 'agent_thought_chunk',
                messageId: event.messageId,
                content,
              }
            : {
                sessionUpdate: 'agent_message_chunk',
                messageId: event.messageId,
                content,
              },
        ];
      }

      case 'message_retracted': {
        const updates: V2SessionUpdate[] = [];
        for (const kind of event.kinds) {
          if (kind === 'thought') {
            updates.push({
              sessionUpdate: 'agent_thought',
              messageId: event.messageId,
              content: [],
            });
          } else {
            updates.push({
              sessionUpdate: 'agent_message',
              messageId: event.messageId,
              content: [],
            });
          }
        }
        return updates;
      }

      case 'user_message':
        return [
          {
            sessionUpdate: 'user_message',
            messageId: event.messageId,
            content: event.content,
          },
        ];

      case 'session_info':
        return [
          {
            sessionUpdate: 'session_info_update',
            title: event.title,
            updatedAt: event.updatedAt,
          },
        ];

      case 'usage': {
        let costField:
          | { cost: { amount: number; currency: string } | null }
          | undefined;
        if (event.credits !== undefined) {
          this.hasReportedCost = true;
          costField = {
            cost: {
              amount: event.credits,
              currency: 'FSC',
            },
          };
        } else if (this.hasReportedCost) {
          this.hasReportedCost = false;
          costField = { cost: null };
        }
        return [
          {
            sessionUpdate: 'usage_update',
            used: event.used,
            size: event.size,
            ...costField,
            ...(event.contextUsageRatio !== undefined && {
              _meta: {
                factory: {
                  contextUsageRatio: event.contextUsageRatio,
                },
              },
            }),
          },
        ];
      }

      case 'session_settings':
        if (event.configOptions === undefined) return [];
        return [
          {
            sessionUpdate: 'config_option_update',
            configOptions: toV2SessionConfigOptions(event.configOptions),
          },
        ];

      case 'available_commands':
        return [
          {
            sessionUpdate: 'available_commands_update',
            availableCommands: toV2AvailableCommands(event.commands),
          },
        ];

      case 'notice':
      case 'plan':
      case 'tool_call':
      case 'subagent_link':
      case 'execute_progress':
      case 'tool_call_result':
        return [];

      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }
}
