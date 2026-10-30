import { isJsonObject } from '@factory/droid-core/llms/client/structured-output';
import { structuredOutputCliTool } from '@factory/droid-core/tools/definitions';

import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { StructuredOutputCliExecutor } from '@/tools/executors/client/structured-output-cli';
import { getTUIToolRegistry } from '@/tools/registry';
import { assertValidStructuredOutputFormat } from '@/utils/structuredOutput';

import type { InputJSONSchema } from '@factory/droid-core/tools/types';
import type { OutputFormat } from '@factory/droid-sdk-core/protocol/droid';

/** Configure the session-scoped StructuredOutput capability. */
export function configureStructuredOutputTool(
  outputFormat: OutputFormat | null
): void {
  if (outputFormat) {
    assertValidStructuredOutputFormat(outputFormat);
  }
  const runtimeConfig = getExecRuntimeConfig();
  runtimeConfig.setStructuredOutputFormat(outputFormat);
  const registry = getTUIToolRegistry();
  registry.unregisterTool(structuredOutputCliTool.id);
  if (!outputFormat) {
    return;
  }
  registry.register({
    tool: {
      ...structuredOutputCliTool,
      inputSchema: {
        ...outputFormat.schema,
        type: 'object',
        properties: isJsonObject(outputFormat.schema.properties)
          ? outputFormat.schema.properties
          : {},
      } satisfies InputJSONSchema,
    },
    executorFactory: () => new StructuredOutputCliExecutor(),
  });
}
