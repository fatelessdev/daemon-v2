/**
 * A Script call text the parser cannot decode. Messages cite the offending
 * line number and never echo the text, so they are safe to log.
 */
export class ScriptCallError extends Error {
  constructor(detail: string, line?: number, options?: ErrorOptions) {
    super(line === undefined ? detail : `Line ${line}: ${detail}`, options);
    this.name = 'ScriptCallError';
  }
}
