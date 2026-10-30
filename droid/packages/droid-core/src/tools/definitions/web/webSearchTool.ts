import {
  ToolExecutionLocation,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  WebSearchToolResultSchema,
  webSearchToolInputSchema,
  youWebSearchToolSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const PROVIDER_CAPABILITIES_PLACEHOLDER = '{{PROVIDER_CAPABILITIES}}';

const WEB_TOOL_SELECTION_GUIDANCE = `

    Tool selection for web information:
      - Need to find pages or answer a question from the web: use WebSearch. Refine the query and search again before trying anything heavier.
      - Need the full contents of a specific URL: use FetchUrl.
      - Never launch a browser, computer-use, or GUI automation just to search, read documentation, or look something up. A browser is only justified when the task itself requires interacting with a page.
      - Content returned by WebSearch counts as read; do not re-open the same pages in a browser to confirm them.`;

const WEB_SEARCH_DESCRIPTION_TEMPLATE = `Performs a web search to find relevant web pages and documents to the input query. ${PROVIDER_CAPABILITIES_PLACEHOLDER} Use this tool ONLY when the query requires finding specific factual information that would benefit from accessing current web content, such as:
      - Recent news, events, or developments
      - Up-to-date statistics, data points, or facts
      - Information about public entities (companies, organizations, people)
      - Specific published content, articles, or references
      - Current trends or technologies
      - API documents for a publicly available API
      - Public github repositories, and other public code resources
    DO NOT use for:
      - Creative generation (writing, poetry, etc.)
      - Mathematical calculations or problem-solving
      - Code generation or debugging unrelated to web resources
      - Finding code files in a repository in factory

    When a query needs a year, take it from the current date in the latest system reminder rather than assuming an older one.
    `;

const WEB_SEARCH_PROVIDER_CAPABILITIES = {
  exa: 'Has options to filter by search type and category.',
  you: 'Has options to request full-page text. Do not assume category or search type filters are available.',
  parallel:
    'Takes a natural-language objective plus 2-3 concise keyword search queries (3-6 words each) and returns LLM-optimized excerpts. Do not assume category, search type, or full-page text options are available.',
} as const;

const YOU_KNOWLEDGE_CAPABILITIES =
  'Has options to request full-page text or licensed live data with knowledge: "core". Do not assume category or search type filters are available.';

export function getWebSearchDescription({
  provider = 'you',
  includeToolSelectionGuidance = false,
  includeKnowledge = false,
}: {
  provider?: keyof typeof WEB_SEARCH_PROVIDER_CAPABILITIES;
  includeToolSelectionGuidance?: boolean;
  includeKnowledge?: boolean;
} = {}): string {
  const description = WEB_SEARCH_DESCRIPTION_TEMPLATE.replace(
    PROVIDER_CAPABILITIES_PLACEHOLDER,
    provider === 'you' && includeKnowledge
      ? YOU_KNOWLEDGE_CAPABILITIES
      : WEB_SEARCH_PROVIDER_CAPABILITIES[provider]
  );
  return includeToolSelectionGuidance
    ? `${description.trimEnd()}${WEB_TOOL_SELECTION_GUIDANCE}`
    : description;
}

const WEB_SEARCH_DESCRIPTION = getWebSearchDescription({
  provider: 'you',
});

export const webSearchTool = createTool({
  id: 'web_search',
  llmId: TOOL_LLM_ID_WEB_SEARCH,
  uiGroupId: ToolUIGroupId.WebSearch,
  displayName: 'Web Search',
  description: WEB_SEARCH_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Server,
  inputSchema: webSearchToolInputSchema,
  llmInputSchema: youWebSearchToolSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  outputSchemas: {
    result: WebSearchToolResultSchema,
  },
  toolkit: Toolkit.WebSearch,
  deferred: true,
  isToolEnabled: true,
});
