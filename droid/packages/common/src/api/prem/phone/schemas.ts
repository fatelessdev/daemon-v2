import { z } from 'zod';

import { PhoneNumberSchema } from '../../../shared/schemas';
import { PHONE_LINK_CODE_MAX_LENGTH } from './constants';
import { PhoneLinkCodeOutcome } from './enums';

const PhoneAccountLinkSchema = z.object({
  id: z.string(),
  phoneNumber: z.string(),
});

export const PhoneAccountLinkResponseSchema = z.object({
  link: PhoneAccountLinkSchema.nullable(),
});

export const RedeemPhoneAccountLinkRequestSchema = z.object({
  challengeId: z.string().uuid(),
  code: z.string().min(1).max(64),
  /** The phone that received the code, which must match the challenge. */
  phoneNumber: PhoneNumberSchema,
});

export const RedeemPhoneAccountLinkResponseSchema = z.object({
  link: PhoneAccountLinkSchema,
});

/** The member a link code was issued to. */
const PhoneLinkCodeOwnerSchema = z.object({
  organizationId: z.string().min(1),
  ownerId: z.string().min(1),
});

export const PhoneLinkChallengeRequestSchema = z.object({
  phoneNumber: PhoneNumberSchema,
  /**
   * The code from a `LINK <code>` text, which the app shows a member so they
   * can link the phone they text it from.
   */
  linkCode: z.string().min(1).max(PHONE_LINK_CODE_MAX_LENGTH).optional(),
  /**
   * The member a `pending` answer named, once the caller has checked that
   * they may text. Only then does Prem link the phone with `linkCode`.
   */
  linkCodeOwner: PhoneLinkCodeOwnerSchema.optional(),
});

/**
 * The account a phone is linked to, or the verification code just issued to
 * it. Both are null when the phone is unlinked and may not get a code right
 * now, which is also how a reader treats an answer it does not recognize.
 * The link's `id` names this linking of the phone: unlinking retires it and
 * linking again mints another.
 */
export const PhoneLinkChallengeResponseSchema = z.object({
  link: z
    .object({
      id: z.string(),
      organizationId: z.string(),
      ownerId: z.string(),
    })
    .nullable(),
  challenge: z.object({ challengeId: z.string(), code: z.string() }).nullable(),
  /**
   * What Prem did with the request's `linkCode`. Every Prem that reads link
   * codes answers it, so a caller that sent a code and finds it missing is
   * talking to a Prem that ignored the code.
   */
  linkCode: z
    .object({
      // An outcome this reader does not know gets the safe answer: a retry
      // reply that neither links the phone nor forwards the text.
      outcome: z
        .nativeEnum(PhoneLinkCodeOutcome)
        .catch(PhoneLinkCodeOutcome.Rejected),
      /** The member a `pending` code belongs to; null otherwise. */
      owner: PhoneLinkCodeOwnerSchema.nullable(),
    })
    .optional(),
});

/**
 * A code for the signed-in member to text from the phone they want linked:
 * send `message` to `phoneNumber` within `expiresInMs`.
 */
export const PhoneLinkCodeResponseSchema = z.object({
  message: z.string(),
  /** E.164; Global validates it before Prem passes it on. */
  phoneNumber: z.string(),
  /**
   * How long the code stays valid, measured by Prem when it answered. A
   * client counts down from when it got the answer, so a device clock that
   * disagrees with Prem's cannot hide a valid code or offer an expired one.
   */
  expiresInMs: z.number().nonnegative(),
});

/** A link as the challenge route returned it. */
export const PhoneLinkVerifyRequestSchema = z.object({
  linkId: z.string().uuid(),
  organizationId: z.string().min(1),
  ownerId: z.string().min(1),
});

/** Whether the account still holds that link. */
export const PhoneLinkVerifyResponseSchema = z.object({
  linked: z.boolean(),
});
