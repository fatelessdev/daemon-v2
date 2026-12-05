import { z } from 'zod';

import { ConnectorListItemSchema } from '../../../connectors/schemas';

export const ServiceAccountConnectorParamsSchema = z.object({
  serviceAccountId: z.string().min(1).describe('Service account ID'),
  connector: z
    .string()
    .min(1)
    .describe('Connector slug, as listed in `connectors[].slug`.'),
});

export const CreateServiceAccountConnectorLinkRequestSchema = z.object({
  callbackUrl: z
    .string()
    .url()
    .optional()
    .describe(
      'Page to return the browser to after connecting. Used only when it is a Factory app page; any other URL is ignored and the default page is used.'
    ),
});

const { shape: item } = ConnectorListItemSchema;

/** The Settings connector list item with public descriptions. */
const ServiceAccountConnectorV0Schema = ConnectorListItemSchema.extend({
  slug: item.slug.describe('Connector slug, used in connector paths.'),
  name: item.name.describe('Display name.'),
  imageUrl: item.imageUrl.describe('Logo URL.'),
  description: item.description.describe('Short description.'),
  isConnected: item.isConnected.describe(
    'Whether the service account has connected this connector.'
  ),
  requiresAdminConfiguration: item.requiresAdminConfiguration.describe(
    'True when the connector needs an organization OAuth app that an administrator has not configured yet, so it cannot be connected.'
  ),
  hasRevocableSharedAppConnection:
    item.hasRevocableSharedAppConnection.describe(
      "True when the account still holds a connection made through Factory's shared OAuth app, which disconnecting removes."
    ),
});

export const ServiceAccountConnectorListV0ResponseSchema = z.object({
  connectors: z
    .array(ServiceAccountConnectorV0Schema)
    .describe("Connectors available in the service account's organization."),
});

export const ServiceAccountConnectorLinkV0ResponseSchema = z.object({
  magicLinkUrl: z
    .string()
    .describe(
      'Link a person opens in a browser to finish connecting the service account. Treat it as a secret and do not log it.'
    ),
});

export const DisconnectedServiceAccountConnectorV0ResponseSchema = z.object({
  success: z.boolean().describe('Always `true`.'),
});
