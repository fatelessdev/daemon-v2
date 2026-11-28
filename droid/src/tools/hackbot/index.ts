import { isHackbotAirgapSession } from '@/sandbox/hackbotAirgap';
import { registerBuiltinTuiTool } from '@/tools/registry';
import { HACKBOT_NATIVE_TOOLS } from '@/tools/hackbot/definitions';
import { HackbotGatewayToolExecutor } from '@/tools/hackbot/executor';

export { HACKBOT_NATIVE_TOOLS } from '@/tools/hackbot/definitions';
export {
  buildGatewayPayload,
  callHackbotGateway,
  HackbotGatewayToolExecutor,
} from '@/tools/hackbot/executor';

/** Registers all 6 live native `hb_*` tools (dynamically gated on `isHackbotAirgapSession()`). */
export function registerHackbotNativeTools(): void {
  for (const tool of HACKBOT_NATIVE_TOOLS) {
    registerBuiltinTuiTool({
      tool: {
        ...tool,
        isToolEnabled: () => isHackbotAirgapSession(),
      },
      executorFactory: () => new HackbotGatewayToolExecutor(tool.id),
    });
  }
}
