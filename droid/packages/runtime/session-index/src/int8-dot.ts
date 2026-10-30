import { MetaError } from '@factory/logging/errors';

import { int8DotWasm } from './int8-dot.generated';

import type { Int8Rows } from './types';

/** Bytes of a row one SIMD step reads; a row's length is a multiple of it. */
const STEP_BYTES = 16;
const PAGE_BYTES = 65_536;

type DotsExport = (
  query: number,
  rows: number,
  count: number,
  dimensions: number,
  results: number
) => void;

/** Writes the dot product of the query with each of the first `count` rows. */
type Score = (count: number) => void;

/** Resolved once per process; `null` when the engine rejects the module. */
let kernel: WebAssembly.Module | null | undefined;

function isDotsExport(value: unknown): value is DotsExport {
  return typeof value === 'function';
}

function resolveKernel(): WebAssembly.Module | null {
  if (kernel === undefined) {
    const bytes = int8DotWasm();
    // JSC disables Wasm SIMD on x64 CPUs without AVX, and Bun 1.4 still runs
    // on them; validation is the engine's own answer.
    kernel = WebAssembly.validate(bytes) ? new WebAssembly.Module(bytes) : null;
  }
  return kernel;
}

function simdScore(
  module: WebAssembly.Module,
  memory: WebAssembly.Memory,
  layout: { queryAt: number; rowsAt: number; resultsAt: number },
  dimensions: number
): Score {
  const { dots } = new WebAssembly.Instance(module, { env: { memory } })
    .exports;
  if (!isDotsExport(dots)) {
    throw new MetaError('The int8 dot module does not export its kernel');
  }
  const { queryAt, rowsAt, resultsAt } = layout;
  return (count) => dots(queryAt, rowsAt, count, dimensions, resultsAt);
}

/** The exact sums the kernel computes, over the same views. */
function scalarScore(
  query: Int16Array,
  values: Int8Array,
  results: Int32Array
): Score {
  const dimensions = query.length;
  return (count) => {
    for (let row = 0; row < count; row += 1) {
      const at = row * dimensions;
      let sum = 0;
      for (let index = 0; index < dimensions; index += 1) {
        sum += (query[index] ?? 0) * (values[at + index] ?? 0);
      }
      results[row] = sum;
    }
  };
}

/**
 * One memory per matrix, laid out as the query widened to int16, then the
 * rows, then one int32 result per row. The memory never grows, so the views
 * over it stay attached for its whole life.
 */
export function allocateInt8Rows(
  capacity: number,
  dimensions: number
): Int8Rows {
  if (
    !Number.isInteger(capacity) ||
    capacity < 0 ||
    !Number.isInteger(dimensions) ||
    dimensions <= 0 ||
    dimensions % STEP_BYTES !== 0
  ) {
    throw new MetaError(
      'Int8 rows need a whole capacity and dimensions in multiples of 16',
      { count: capacity, length: dimensions }
    );
  }
  const queryAt = 0;
  const rowsAt = dimensions * Int16Array.BYTES_PER_ELEMENT;
  const resultsAt = rowsAt + capacity * dimensions;
  const bytes = resultsAt + capacity * Int32Array.BYTES_PER_ELEMENT;
  const memory = new WebAssembly.Memory({
    initial: Math.max(1, Math.ceil(bytes / PAGE_BYTES)),
  });
  const query = new Int16Array(memory.buffer, queryAt, dimensions);
  const values = new Int8Array(memory.buffer, rowsAt, capacity * dimensions);
  const results = new Int32Array(memory.buffer, resultsAt, capacity);
  const module = resolveKernel();
  const score = module
    ? simdScore(module, memory, { queryAt, rowsAt, resultsAt }, dimensions)
    : scalarScore(query, values, results);
  return {
    values,
    dot(vector, count) {
      if (
        vector.length !== dimensions ||
        !Number.isInteger(count) ||
        count < 0 ||
        count > capacity
      ) {
        throw new MetaError('Int8 dot query or row count does not fit', {
          count,
          length: vector.length,
        });
      }
      query.set(vector);
      score(count);
      return results.subarray(0, count);
    },
  };
}
