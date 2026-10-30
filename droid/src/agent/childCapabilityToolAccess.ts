import { structuredOutputCliTool } from '@factory/droid-core/tools/definitions';

import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';

function isSessionConfiguredTool(toolId: string): boolean {
  return toolId === structuredOutputCliTool.id;
}

/** Whether hidden session configuration makes a capability tool available. */
export function isToolGrantedByConfiguredChildCapability(
  toolId: string
): boolean {
  return (
    toolId === structuredOutputCliTool.id &&
    getExecRuntimeConfig().getStructuredOutputFormat() !== null
  );
}

/** Apply session-capability availability rules to any registered tool. */
export function isToolAvailableUnderChildCapabilityPolicy(
  toolId: string
): boolean {
  return (
    !isSessionConfiguredTool(toolId) ||
    isToolGrantedByConfiguredChildCapability(toolId)
  );
}
