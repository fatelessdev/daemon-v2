import { inspectJsonRpcEnvelope as inspectJsonRpcEnvelopeImpl } from '@factory/daemon-sdk';

export function inspectJsonRpcEnvelope(
  message: unknown
): ReturnType<typeof inspectJsonRpcEnvelopeImpl> {
  return inspectJsonRpcEnvelopeImpl(message);
}
