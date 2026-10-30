import {
  McpStatus,
  type McpStatusChangedNotification,
} from '@factory/droid-sdk-core/protocol/droid';

type McpStatusSummary = McpStatusChangedNotification['summary'];

export function deriveMcpStatusFromSummary(
  summary: McpStatusSummary
): McpStatus {
  if (summary.configError) {
    return McpStatus.Failed;
  }

  if (summary.total === 0 || summary.disabled === summary.total) {
    return McpStatus.NoServers;
  }

  if (summary.connecting > 0) {
    return McpStatus.Initializing;
  }

  if (summary.failed > 0) {
    return McpStatus.Failed;
  }

  if (summary.connected > 0) {
    return McpStatus.Ready;
  }

  return McpStatus.NoServers;
}
