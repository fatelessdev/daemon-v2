import { isBedrockCustomModel } from '@factory/utils/models';

import type { CustomModel } from '@factory/common/settings';

function isOpenCodeApiEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl || !URL.canParse(baseUrl)) return false;
  const endpoint = new URL(baseUrl);
  return (
    endpoint.origin === 'https://opencode.ai' &&
    /^\/(?:zen|inference)(?:\/|$)/.test(endpoint.pathname)
  );
}

// OpenCode requires conversation affinity on main and auxiliary requests.
// Keep explicit overrides, including differently cased HTTP header names.
export function getOpenCodeSessionHeaders({
  customModel,
  sessionId,
  customHeaders,
}: {
  customModel: Pick<CustomModel, 'baseUrl' | 'bedrock'>;
  sessionId: string;
  customHeaders: Record<string, string>;
}): Record<string, string> {
  const includeSessionHeader =
    !isBedrockCustomModel(customModel) &&
    isOpenCodeApiEndpoint(customModel.baseUrl) &&
    sessionId &&
    !Object.keys(customHeaders).some(
      (name) => name.toLowerCase() === 'x-opencode-session'
    );
  return includeSessionHeader ? { 'x-opencode-session': sessionId } : {};
}
