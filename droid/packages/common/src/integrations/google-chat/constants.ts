import { GoogleChatAppCommand } from './enums';

import type { GoogleChatAppCommandConfig } from './types';

/**
 * Commands as entered in every Chat app's configuration. Google has no API
 * for that setting, so a change here must also be applied by hand in each
 * app's console (see `apps/scripts/src/google-chat-config/README.md`).
 */
export const GOOGLE_CHAT_APP_COMMANDS: Readonly<
  Record<GoogleChatAppCommand, GoogleChatAppCommandConfig>
> = {
  [GoogleChatAppCommand.Help]: {
    id: 1,
    slashCommand: '/help',
    description: 'Show what Factory can do (only visible to you)',
  },
  [GoogleChatAppCommand.Connect]: {
    id: 2,
    slashCommand: '/connect',
    description: 'SSH steps for this thread (only visible to you)',
  },
  [GoogleChatAppCommand.Stop]: {
    id: 3,
    slashCommand: '/stop',
    description: "Stop Factory's run in this thread",
  },
  [GoogleChatAppCommand.Bug]: {
    id: 4,
    slashCommand: '/bug',
    description: 'Report a bug (only visible to you)',
  },
};

/**
 * The only scope the Workspace admin connect flow requests: it reads the
 * Workspace customer ID and primary domain from the Admin SDK (the ID is
 * stored in the `user.domainId` form Chat events carry). Only Workspace admins
 * can use it, which is what makes the flow admin-only. Each hosted app's OAuth consent screen must list
 * it under Data Access, where Google classifies it as sensitive.
 */
export const GOOGLE_CHAT_CONNECT_SCOPE =
  'https://www.googleapis.com/auth/admin.directory.customer.readonly';

/**
 * Each app's add-on service agent, which signs every request Chat sends.
 * Google derives it from the project number and shows it read-only under
 * Configuration > Connection settings.
 */
export const GOOGLE_CHAT_ADD_ON_SERVICE_ACCOUNTS = {
  devLocal: 'service-469802476761@gcp-sa-gsuiteaddons.iam.gserviceaccount.com',
  development:
    'service-702668292668@gcp-sa-gsuiteaddons.iam.gserviceaccount.com',
  production:
    'service-538035325073@gcp-sa-gsuiteaddons.iam.gserviceaccount.com',
} as const;
