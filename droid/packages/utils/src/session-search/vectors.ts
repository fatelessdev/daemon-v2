import { MetaError } from '@factory/logging/errors';

import type { Int8Embedding } from './types';

/**
 * The int8 codec every session-search vector passes through: the device
 * quantizes and stores it, and semantic search scores it as stored, against
 * a query quantized the same way.
 *
 * Each value is a signed byte; `value * scale` approximates the unit vector.
 */

/**
 * Symmetric int8 encoding of a vector after normalizing it to unit length.
 * `dimensions` is what the embedding model declares; any other length throws.
 */
export function quantizeEmbedding(
  vector: ArrayLike<number>,
  dimensions: number
): Int8Embedding {
  if (vector.length !== dimensions) {
    throw new MetaError('Embedding dimensions do not match the recipe', {
      source: 'session-search',
      count: vector.length,
    });
  }
  let squared = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index];
    if (value === undefined || !Number.isFinite(value)) {
      throw new MetaError('Embedding contains a non-finite value', {
        source: 'session-search',
      });
    }
    squared += value * value;
  }
  const norm = Math.sqrt(squared);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new MetaError('Embedding has an invalid norm', {
      source: 'session-search',
    });
  }
  let maximum = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index] ?? Number.NaN;
    maximum = Math.max(maximum, Math.abs(value / norm));
  }
  const scale = maximum / 127;
  const values = new Int8Array(dimensions);
  for (let index = 0; index < dimensions; index += 1) {
    const value = vector[index] ?? Number.NaN;
    values[index] = Math.max(
      -127,
      Math.min(127, Math.round(value / norm / scale))
    );
  }
  return { values, scale };
}
