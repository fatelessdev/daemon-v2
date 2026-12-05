import { z } from 'zod';

import { isPostgresText } from '@factory/droid-sdk-core/protocol/shared';

import { SESSION_TITLE_MAX_LENGTH } from '../sessions/constants';
import { POSTGRES_TEXT_MESSAGE } from './constants';

// Kept apart from Prem's other schemas so the storage broker's contracts can
// use the title rule without bundling every Prem schema.

/** A session title Prem can store; hybrid metadata titles follow the same rule. */
export const SessionTitleSchema = z
  .string()
  .min(1)
  .max(SESSION_TITLE_MAX_LENGTH)
  .refine(isPostgresText, POSTGRES_TEXT_MESSAGE);
