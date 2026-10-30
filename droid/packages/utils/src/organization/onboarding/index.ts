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

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

interface OnboardingUserAgent {
  isBot?: boolean;
  browser?: { name?: string };
  device?: { type?: string };
  os?: { name?: string };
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
