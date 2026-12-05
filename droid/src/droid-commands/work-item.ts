import { fetch } from '@factory/droid-core/api/fetch';
import {
  workItemCommandInputs,
  workItemCommandResults,
} from '@factory/droid-core/tools/definitions/cli';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { DROID_COMMAND_NAMES } from '@factory/droid-sdk-core/protocol/tools';
import { Metrics, logInfo } from '@factory/logging';
import { parseWorkItemUrl } from '@factory/utils/workItem';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { backendRequest, noSessionFailure } from '@/droid-commands/runner';
import type { DroidCommand } from '@/droid-commands/types';
import { getSettingsService } from '@/services/SettingsService';

import type { z } from 'zod';

const LINK_WORK_TOOL_METRIC = 'link_work_tool_invocation_count';

async function linkSession(
  workItemUrl: string,
  sessionId: string | undefined
): Promise<z.output<typeof workItemCommandResults.link>> {
  if (!sessionId) throw noSessionFailure();
  if (!(getSettingsService().getSettings().general?.cloudSessionSync ?? true)) {
    throw new DroidCommandError(
      DroidCommandFailureCode.Unavailable,
      'Session contents sync is required to link work items, but it is currently disabled.'
    );
  }
  // The input schema admits only a URL this parses.
  const { url, platform, ticketId } = parseWorkItemUrl(workItemUrl)!;
  await backendRequest(() =>
    fetch(`/api/sessions/${sessionId}/work-item`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workItemUrl: url }),
    })
  );
  logInfo('[Tool] Session work item updated', { sessionId });
  return { workItemUrl: url, platform, ticketId };
}

const link: DroidCommand<
  typeof workItemCommandInputs.link,
  typeof workItemCommandResults.link
> = {
  name: DROID_COMMAND_NAMES.WorkItemLink,
  replaces: ['link-work-item-cli', 'LinkWorkItem'],
  description:
    'Attribute this Droid session to a Linear work item for cost and productivity tracking. Call it ONLY when the user clearly identifies the specific ticket this session is working on (names a Linear ticket, pastes its URL, or the branch or PR unambiguously maps to one). Do NOT guess or link tickets merely mentioned in passing. Pass the full Linear URL (bare ticket keys and non-Linear URLs are rejected). A person can override it with the /link-work command; the last write wins.',
  input: workItemCommandInputs.link,
  result: workItemCommandResults.link,
  sideEffects: [SandboxSideEffect.ExternalService],
  backendOnly: true,
  sessionOnly: true,
  deferred: false,
  async run({ workItemUrl }, { sessionId }) {
    let linked = false;
    try {
      const result = await linkSession(workItemUrl, sessionId);
      linked = true;
      return result;
    } finally {
      Metrics.addToCounter(LINK_WORK_TOOL_METRIC, 1, {
        status: linked ? 'success' : 'failure',
      });
    }
  },
};

export const WORK_ITEM_COMMANDS: readonly DroidCommand[] = Object.freeze([
  link,
]);
