import { HttpStatusCode, ResponseError } from '@factory/logging/errors';

/** Startup surfaces handle selection failures without falling back to Factory. */
export class AuthDeploymentSelectionError extends ResponseError {
  constructor(filePath: string, cause: unknown) {
    super(
      `Could not load the saved authentication deployment at ${JSON.stringify(filePath)}.\n` +
        'Repair the file or its permissions, then restart. To reset the selection, back up and remove only this file; the next launch selects Factory-managed. Saved credentials are not removed.',
      HttpStatusCode.InvalidData,
      { cause }
    );
    this.name = 'AuthDeploymentSelectionError';
    Object.setPrototypeOf(this, AuthDeploymentSelectionError.prototype);
  }
}
