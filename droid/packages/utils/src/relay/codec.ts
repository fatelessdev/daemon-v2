import { RelayEnvelopeSchema } from '@factory/common/relay';

import type { RelayEnvelope } from '@factory/common/relay';

export function encodeEnvelope(envelope: RelayEnvelope): string {
  return JSON.stringify(envelope);
}

export function decodeEnvelope(raw: string): RelayEnvelope {
  const parsed: unknown = JSON.parse(raw);
  return RelayEnvelopeSchema.parse(parsed);
}
