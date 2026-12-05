import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { COMPLIANCE_CAPABILITIES } from '../../../organization/constants';
import { OpenAiPspStorageMode } from '../../../settings/enums';
import {
  CHAT_WARNING_DESCRIPTION_MAX_LENGTH,
  OPENAI_PSP_DISCLOSURE_FORMAT,
} from './constants';

import type { SetComplianceRestrictionRequest } from './types';

/**
 * Ops-owned, per-organization storage configuration; never inherited from a
 * root. Absent means Factory-managed storage, which needs no setup.
 * `storageReady` gates only `customer_managed` storage.
 */
export const OpenAiPspConfigSchema = wireRole(
  z.object({
    storageMode: z.string().optional(),
    storageReady: z.boolean().optional(),
  }),
  'read'
);

/** English copy is legal data, not an application translation resource. */
export const OpenAiPspDisclosureCopySchema = wireRole(
  z.object({
    formatVersion: z.number(),
    language: z.string(),
    title: z.string(),
    paragraphs: z.array(z.string()),
    acknowledgment: z.string(),
    /** Shown under the paragraphs; part of the accepted legal text. */
    links: z.array(z.object({ label: z.string(), url: z.string() })).optional(),
    labels: z.object({
      name: z.string(),
      review: z.string(),
      accept: z.string(),
      revoke: z.string(),
      cancel: z.string(),
      optedIn: z.string(),
      notOptedIn: z.string(),
      previousConsent: z.string(),
      storageNotReady: z.string(),
      savesSeparately: z.string(),
    }),
  }),
  'read'
);

export const OpenAiPspConsentRequestSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('accept-openai-psp-disclosure'),
    termsToken: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({ operation: z.literal('revoke-openai-psp-terms') }),
]);

export const OpenAiPspConsentResponseSchema = z.object({
  disclosure: z
    .object({
      storageMode: z
        .nativeEnum(OpenAiPspStorageMode)
        .optional()
        .catch(undefined),
      storageReady: z.boolean(),
      termsToken: z.string(),
      termsVersion: z.string(),
      contentHash: z.string().optional(),
      copy: OpenAiPspDisclosureCopySchema.optional().catch(undefined),
      isOptedIn: z.boolean(),
      /** A prior acceptance remains revocable even when the current terms differ. */
      hasStoredConsent: z.boolean().optional(),
    })
    .nullable()
    .catch(null)
    .transform((disclosure) => {
      // Never present the wrong disclosure for an unsupported storage mode.
      if (
        !disclosure ||
        disclosure.storageMode === undefined ||
        disclosure.contentHash === undefined ||
        disclosure.copy?.formatVersion !== OPENAI_PSP_DISCLOSURE_FORMAT ||
        disclosure.copy.language !== 'en' ||
        disclosure.copy.links?.some(
          (link) => !link.label.trim() || !link.url.startsWith('https://')
        )
      )
        return null;
      return {
        ...disclosure,
        storageMode: disclosure.storageMode,
        contentHash: disclosure.contentHash,
        copy: disclosure.copy,
      };
    }),
});

export const SetComplianceRestrictionRequestSchema: z.ZodType<SetComplianceRestrictionRequest> =
  z.object({
    capability: z.enum(COMPLIANCE_CAPABILITIES),
    disabled: z.boolean(),
  });

const HTML_MARKUP_PATTERN =
  /<\s*(?:!--|!doctype\b|\?|\/?\s*[a-z][a-z0-9-]*\b)/i;

export const UpdateComplianceChatWarningRequestSchema = z
  .object({
    chatWarningDescription: z
      .string()
      .max(
        CHAT_WARNING_DESCRIPTION_MAX_LENGTH,
        `Chat warning must be ${CHAT_WARNING_DESCRIPTION_MAX_LENGTH} characters or fewer.`
      )
      .refine(
        (description) => !HTML_MARKUP_PATTERN.test(description),
        'HTML is not allowed in chat warnings.'
      ),
  })
  .strict();
