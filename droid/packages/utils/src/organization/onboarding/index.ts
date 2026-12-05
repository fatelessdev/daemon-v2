import { ORGANIZATION_CREATE_NAME_MAX_LENGTH } from '@factory/common/organization';
import {
  OnboardingEventOrigin,
  OnboardingOrigin,
  OnboardingSignupBrowser,
  OnboardingSignupDevice,
  OnboardingSignupOperatingSystem,
  type OnboardingSignupClient,
} from '@factory/common/organization-onboarding';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { truncateString } from '../../text/unicode';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

interface OnboardingUserAgent {
  isBot?: boolean;
  browser?: { name?: string };
  device?: { type?: string };
  os?: { name?: string };
}

interface DefaultOrganizationNameFormat {
  /** Whole name built around the owner, e.g. "{{owner}}'s org" in the user's language. */
  formatOwnerName: (owner: string) => string;
  /** Name used when neither the first name nor the email gives an owner. */
  fallbackName: string;
}

const ENGLISH_DEFAULT_ORGANIZATION_NAME_FORMAT: DefaultOrganizationNameFormat =
  {
    formatOwnerName: (owner) => `${owner}'s org`,
    fallbackName: 'My org',
  };
// Control characters and invisible bidi/format marks that would make a name
// render differently from how it reads. ZWJ/ZWNJ stay: emoji sequences and
// several scripts need them.
const INVISIBLE_NAME_CHARACTERS =
  /[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;

function cleanOrganizationNameOwner(value: string | null | undefined): string {
  return (value ?? '')
    .replace(INVISIBLE_NAME_CHARACTERS, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Name for an organization created without a naming step. The owner is the
 * first name, else the email local part without a `+tag`; the result is
 * `format.formatOwnerName(owner)` ("<owner>'s org" by default), with the
 * owner shortened so the name fits the create endpoint's length limit. With
 * no usable owner it is `format.fallbackName` ("My org" by default). Clients
 * pass a translated format; the server uses English for clients that send no
 * name.
 */
export function getDefaultOrganizationName({
  email,
  firstName,
  format = ENGLISH_DEFAULT_ORGANIZATION_NAME_FORMAT,
}: {
  email?: string;
  firstName?: string | null;
  format?: DefaultOrganizationNameFormat;
}): string {
  const owner =
    cleanOrganizationNameOwner(firstName) ||
    cleanOrganizationNameOwner(email?.split('@')[0]?.split('+')[0]);
  if (!owner) {
    return truncateString(
      format.fallbackName,
      ORGANIZATION_CREATE_NAME_MAX_LENGTH
    ).trim();
  }
  const ownerBudget =
    ORGANIZATION_CREATE_NAME_MAX_LENGTH - format.formatOwnerName('').length;
  const truncatedOwner = truncateString(owner, ownerBudget).trimEnd();
  return truncateString(
    format.formatOwnerName(truncatedOwner),
    ORGANIZATION_CREATE_NAME_MAX_LENGTH
  ).trim();
}

/** Narrows untrusted input to a supported onboarding entry-point origin. */
export function isOnboardingOrigin(value: unknown): value is OnboardingOrigin {
  return Object.values(OnboardingOrigin).some((origin) => origin === value);
}

/**
 * Maps a signup entry point to the corresponding persisted event origin.
 *
 * Any value other than the CLI or desktop origin falls back to Web.
 * This keeps the helper defensive even when used without router validation.
 */
export function getOnboardingEventOrigin(
  origin?: unknown
):
  | OnboardingEventOrigin.Web
  | OnboardingEventOrigin.Cli
  | OnboardingEventOrigin.Desktop {
  if (origin === OnboardingOrigin.Cli) return OnboardingEventOrigin.Cli;
  if (origin === OnboardingOrigin.Desktop) return OnboardingEventOrigin.Desktop;
  return OnboardingEventOrigin.Web;
}

/** True only for response text that can be shown, not thinking or tool-only output. */
export function hasOnboardingResponseText(
  message: Pick<
    FactoryDroidMessage,
    'role' | 'visibility' | 'hiddenFromUserViews'
  > & {
    content: ReadonlyArray<{ type: string; text?: string }>;
  }
): boolean {
  return (
    message.role === MessageRole.Assistant &&
    message.visibility !== MessageVisibility.LLMOnly &&
    !message.hiddenFromUserViews &&
    message.content.some(
      (block) =>
        block.type === MessageContentBlockType.Text &&
        Boolean(block.text?.trim())
    )
  );
}

function browserFamily(name?: string): OnboardingSignupBrowser {
  const value = name?.toLowerCase();
  if (!value) return OnboardingSignupBrowser.Unknown;
  if (value.includes('edge') || value.startsWith('edg'))
    return OnboardingSignupBrowser.Edge;
  if (value.includes('samsung')) return OnboardingSignupBrowser.SamsungInternet;
  if (value.includes('opera')) return OnboardingSignupBrowser.Opera;
  if (value.includes('firefox')) return OnboardingSignupBrowser.Firefox;
  if (value.includes('chrome') || value.includes('chromium'))
    return OnboardingSignupBrowser.Chrome;
  if (value.includes('safari')) return OnboardingSignupBrowser.Safari;
  return OnboardingSignupBrowser.Other;
}

function operatingSystem(name?: string): OnboardingSignupOperatingSystem {
  const value = name?.toLowerCase();
  if (!value) return OnboardingSignupOperatingSystem.Unknown;
  if (value.includes('android')) return OnboardingSignupOperatingSystem.Android;
  if (value.includes('chrome os') || value.includes('chromium os'))
    return OnboardingSignupOperatingSystem.ChromeOs;
  if (value.includes('ios') || value.includes('ipad'))
    return OnboardingSignupOperatingSystem.Ios;
  if (value.includes('mac')) return OnboardingSignupOperatingSystem.MacOs;
  if (value.includes('windows')) return OnboardingSignupOperatingSystem.Windows;
  if (value.includes('linux')) return OnboardingSignupOperatingSystem.Linux;
  return OnboardingSignupOperatingSystem.Other;
}

function deviceClass({
  browser,
  device,
  os,
}: OnboardingUserAgent): OnboardingSignupDevice {
  const type = device?.type?.toLowerCase();
  if (type === 'mobile' || type === 'tablet')
    return OnboardingSignupDevice.Mobile;
  if (type || (!browser?.name && !os?.name))
    return OnboardingSignupDevice.Unknown;
  return OnboardingSignupDevice.Desktop;
}

/** Reduces a parsed user agent to bounded, non-identifying signup dimensions. */
export function getOnboardingSignupClient(
  userAgent: OnboardingUserAgent
): OnboardingSignupClient {
  if (userAgent.isBot) {
    return {
      browser: OnboardingSignupBrowser.Unknown,
      device: OnboardingSignupDevice.Unknown,
      operatingSystem: OnboardingSignupOperatingSystem.Unknown,
    };
  }
  return {
    browser: browserFamily(userAgent.browser?.name),
    device: deviceClass(userAgent),
    operatingSystem: operatingSystem(userAgent.os?.name),
  };
}
