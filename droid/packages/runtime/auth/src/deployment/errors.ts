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

/** A computer pinned to a customer Prem origin found a different saved deployment. */
export class ExpectedPremDeploymentError extends ResponseError {
  constructor(
    expectedPremOrigin: string,
    deployment: { kind: string; origin?: string }
  ) {
    super(
      'The saved authentication deployment does not match this computer. Run droid deployment set --private-origin with the expected Prem origin, then restart.',
      HttpStatusCode.InvalidData,
      {
        value: {
          expectedPremOrigin,
          deploymentKind: deployment.kind,
          deploymentOrigin: deployment.origin,
        },
      }
    );
    this.name = 'ExpectedPremDeploymentError';
    Object.setPrototypeOf(this, ExpectedPremDeploymentError.prototype);
  }
}
