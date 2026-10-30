import { BackendRoute } from '@factory/common/api/backend';
import { PrAutofixSubscriptionSchema } from '@factory/common/api/pr-autofix';

import type { BackendClient } from '@/api/BackendClient';

import type {
  PrAutofixSubscription,
  PrAutofixSubscriptionUpsertRequest,
} from '@factory/common/api/pr-autofix';

/** Creates or updates the session's PR auto-fix subscription for one PR. */
export async function upsertPrAutofixSubscription(
  client: BackendClient,
  request: PrAutofixSubscriptionUpsertRequest
): Promise<PrAutofixSubscription> {
  const response = await client.request({
    route: BackendRoute.PrAutofixSubscriptions,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    },
  });
  return PrAutofixSubscriptionSchema.parse(await response.json());
}
