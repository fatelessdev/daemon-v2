import { isDeepStrictEqual } from 'node:util';

import {
  getStructuredOutputSchemaFingerprint,
  validateStructuredOutputSchema,
} from '@factory/droid-core/llms/client/structured-output';
import { StructuredOutputError } from '@factory/droid-core/llms/client/structured-output/errors';

import { MAX_STRUCTURED_OUTPUT_RETRIES } from '@/utils/structuredOutput/constants';

import type { OutputFormat } from '@factory/droid-sdk-core/protocol/droid';

/** One turn's immutable structured-output contract and shared correction budget. */
export class StructuredOutputObligation {
  readonly turnId: string;

  readonly outputFormat: OutputFormat;

  readonly schemaFingerprint: string;

  private correctionRequests = 0;

  private result: Record<string, unknown> | undefined;

  constructor(params: { turnId: string; outputFormat: OutputFormat }) {
    const schemaValidation = validateStructuredOutputSchema(
      params.outputFormat
    );
    if (!schemaValidation.ok) {
      throw new StructuredOutputError(schemaValidation);
    }
    this.turnId = params.turnId;
    this.outputFormat = params.outputFormat;
    this.schemaFingerprint = getStructuredOutputSchemaFingerprint(
      params.outputFormat
    );
  }

  /** Consume one correction request, returning false once the shared budget is exhausted. */
  requestCorrection(): boolean {
    this.correctionRequests += 1;
    return this.correctionRequests <= MAX_STRUCTURED_OUTPUT_RETRIES;
  }

  /** Whether a caller attempted to request more corrections than are allowed. */
  hasExceededCorrectionBudget(): boolean {
    return this.correctionRequests > MAX_STRUCTURED_OUTPUT_RETRIES;
  }

  /** Record the first schema-validated result for this turn. */
  recordResult(
    result: Record<string, unknown>
  ): 'written' | 'unchanged' | 'conflict' {
    if (!this.result) {
      this.result = structuredClone(result);
      return 'written';
    }
    return isDeepStrictEqual(this.result, result) ? 'unchanged' : 'conflict';
  }

  /** Read the accepted result without exposing the obligation's mutable copy. */
  readResult(): Record<string, unknown> | undefined {
    return this.result ? structuredClone(this.result) : undefined;
  }
}
