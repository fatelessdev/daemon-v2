import {
  ToolExecutionLocation,
  TOOL_LLM_ID_FETCH_URL,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';
import { FACTORY_DOCS_PAGES } from './constants';
import { FetchUrlToolResultSchema, fetchUrlToolSchema } from './schema';

export function getFetchUrlDescription(factoryDocsOnly = false): string {
  const capabilities = factoryDocsOnly
    ? 'Fetch Factory docs directly and return Markdown on this customer deployment. For other URLs, use the connected app tools or Execute under their normal permission rules.'
    : 'Fetch an HTTP(S) URL and return Markdown. Supports public pages and connected integration URLs.';
  const scope = factoryDocsOnly ? `Use only ${FACTORY_DOCS_PAGES}. ` : '';
  return `${capabilities}

When the link's app is already connected and its tools are in your tool list, read the document through those tools instead; they see content this tool cannot.

When a named link is out of reach or a fetch fails, report what is blocking you: another page about the same topic is not what the user asked for.

${scope}Do not call for localhost or loopback hosts; private or link-local IPs (including 0.0.0.0 and ::1); *.local or *.internal hosts; known corporate-internal hosts; non-HTTP(S) schemes; credentialed, tokenized, or session URLs; URLs carrying secrets or private data from the conversation; creation/action URLs; or endpoints requiring a non-GET request. Redirect targets are validated.`;
}

export const fetchUrlTool = createTool({
  id: 'fetch_url',
  llmId: TOOL_LLM_ID_FETCH_URL,
  backendOnly: true,
  uiGroupId: ToolUIGroupId.FetchUrl,
  displayName: 'Web Fetch',
  description: getFetchUrlDescription(),
  executionLocation: ToolExecutionLocation.Server,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: fetchUrlToolSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  outputSchemas: {
    result: FetchUrlToolResultSchema,
  },
  toolkit: Toolkit.WebSearch,
  deferred: true,
  isToolEnabled: true,
});
