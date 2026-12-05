import { MetaError } from '@factory/logging/errors';

/** Thrown when a terminal request specifies non-positive or non-integer dimensions. */
export class InvalidTerminalDimensionsError extends MetaError {
  readonly cols: number;

  readonly rows: number;

  constructor(cols: number, rows: number) {
    super(
      'Invalid terminal dimensions: cols and rows must be positive integers',
      { reason: `${cols}x${rows}` }
    );
    Object.setPrototypeOf(this, InvalidTerminalDimensionsError.prototype);
    this.name = 'InvalidTerminalDimensionsError';
    this.cols = cols;
    this.rows = rows;
  }
}
