import { InferenceRegion } from '@factory/common/shared';

import type { ApiProviderModelConfig, VertexLocation } from './types';

function asVertexLocation(value: string): VertexLocation {
  return value as VertexLocation;
}

const VERTEX_LOCATION_BY_INFERENCE_REGION: Record<
  InferenceRegion,
  VertexLocation
> = {
  [InferenceRegion.Global]: asVertexLocation('global'),
  [InferenceRegion.Eu]: asVertexLocation('eu'),
  [InferenceRegion.Us]: asVertexLocation('us'),
  [InferenceRegion.In]: asVertexLocation('asia-south1'),
};

/**
 * Returns a nonempty model/provider location override, or the jurisdiction default
 * when the config or its entry is absent or empty. Model-aware callers must pass
 * the selected provider's config to honor compatibility pins.
 */
export function resolveVertexLocation(
  inferenceRegion: InferenceRegion,
  providerConfig?: ApiProviderModelConfig
): VertexLocation {
  const modelLocation = providerConfig?.locations?.[inferenceRegion];
  if (modelLocation) return asVertexLocation(modelLocation);
  return VERTEX_LOCATION_BY_INFERENCE_REGION[inferenceRegion];
}

// EU and US multi-regions require jurisdictional hosts, not the bare host.
// Single physical regions use `<location>-aiplatform.googleapis.com`.
const VERTEX_MULTI_REGION_HOSTS: Readonly<Record<string, string>> = {
  global: 'aiplatform.googleapis.com',
  eu: 'aiplatform.eu.rep.googleapis.com',
  us: 'aiplatform.us.rep.googleapis.com',
};

/**
 * The Vertex AI API host serving `location`.
 *
 * Must be a `VertexLocation` (i.e. from {@link resolveVertexLocation}), not an
 * `InferenceRegion`.
 */
export function resolveVertexHost(location: VertexLocation): string {
  const effectiveLocation = location || 'global';
  return (
    VERTEX_MULTI_REGION_HOSTS[effectiveLocation] ??
    `${effectiveLocation}-aiplatform.googleapis.com`
  );
}
