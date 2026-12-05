import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { writeFile as writeFileAtomic } from 'atomically';

import {
  HttpStatusCode,
  ResponseError400BadRequest,
} from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { withFileLock } from '../../../file-lock/src';
import { parseJsonResponse } from '../auth/common/parse-response';
import { canonicalizePremOrigin } from '../auth/prem/config';
import { resolveCredentialsBaseDir } from '../credentials/presence';
import { AUTH_DEPLOYMENT_SELECTION_FILENAME } from './constants';
import { AuthDeploymentSelectionError } from './errors';
import { AuthDeploymentSchema, AuthDeploymentSelectionSchema } from './schemas';

import type { CredentialsStorageConfig } from '../storage/common/types';
import type { AuthDeployment } from './schemas';

/** Local deployment preference, independent of whether credentials are saved. */
export class AuthDeploymentSelectionStore {
  private readonly filePath: string;

  constructor(config: Pick<CredentialsStorageConfig, 'baseDir'> = {}) {
    this.filePath = path.join(
      resolveCredentialsBaseDir(config),
      AUTH_DEPLOYMENT_SELECTION_FILENAME
    );
  }

  private normalize(deployment: AuthDeployment): AuthDeployment {
    const parsed = AuthDeploymentSchema.safeParse(deployment);
    if (!parsed.success) {
      throw new ResponseError400BadRequest(
        'The authentication deployment is invalid.'
      );
    }
    return parsed.data.kind === 'factory'
      ? parsed.data
      : {
          ...parsed.data,
          origin: canonicalizePremOrigin(parsed.data.origin),
        };
  }

  /** A missing or empty file means Factory; malformed or unreadable files never do. */
  load(): { deployment: AuthDeployment; revision?: string } {
    try {
      const text = readFileSync(this.filePath, 'utf8');
      // The Linux sandbox write-denies this path; when it is missing, bubblewrap
      // leaves an empty mount-point file that outlives an abnormal exit.
      if (text.trim() === '') return { deployment: { kind: 'factory' } };
      const record = parseJsonResponse(
        text,
        AuthDeploymentSelectionSchema,
        'saved authentication deployment',
        HttpStatusCode.InvalidData
      );
      return {
        ...record,
        deployment: this.normalize(record.deployment),
      };
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        return { deployment: { kind: 'factory' } };
      }
      throw new AuthDeploymentSelectionError(this.filePath, error);
    }
  }

  /** Last writer wins; preserve unknown metadata and reject invalid saved state. */
  async save(input: { deployment: AuthDeployment }): Promise<void> {
    const deployment = this.normalize(input.deployment);
    await withFileLock(`${this.filePath}.lock`, async () => {
      const current = this.load();
      await writeFileAtomic(
        this.filePath,
        JSON.stringify({
          ...current,
          version: 1,
          // Preserve the version-1 format for existing readers.
          revision: randomUUID(),
          deployment,
        }),
        { mode: 0o600 }
      );
    });
  }
}
