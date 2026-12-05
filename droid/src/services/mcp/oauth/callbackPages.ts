import escape from 'lodash/escape';

import { FACTORY_LOGO_SVG } from '@factory/utils/brand';

import { getI18n } from '@/i18n';
import { SettledOAuthFlowReason } from '@/services/mcp/enums';

const OAUTH_CALLBACK_AUTO_CLOSE_SECONDS = 5;
const COUNTDOWN_PLACEHOLDER = '__FACTORY_COUNTDOWN_SECONDS__';
const DROID_ICON_SVG = FACTORY_LOGO_SVG.replace(
  'class="factory-logo"',
  'aria-hidden="true"'
)
  .replace('fill="#000000"', 'fill="currentColor"')
  .replace('width="24"', 'width="30"')
  .replace('height="24"', 'height="30"');

function getCountdownMessageHtml(): string {
  const text = escape(
    getI18n().t('common:mcpAuth.autoCloseCountdown', {
      seconds: COUNTDOWN_PLACEHOLDER,
    })
  );

  return text.replace(
    COUNTDOWN_PLACEHOLDER,
    `<span id="countdown">${OAUTH_CALLBACK_AUTO_CLOSE_SECONDS}</span>`
  );
}

function renderPage(params: {
  title: string;
  bodyHtml: string;
  scriptHtml?: string;
}): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(params.title)}</title>
    <style>
      :root {
        color-scheme: dark;
        --background: #000000;
        --muted: #a89895;
        --text: #f2f0f0;
      }

      * {
        box-sizing: border-box;
      }

      body {
        background: var(--background);
        color: var(--text);
        font-family: Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        margin: 0;
        min-height: 100vh;
      }

      .page {
        align-items: center;
        display: flex;
        flex-direction: column;
        justify-content: center;
        min-height: 100vh;
        padding: 24px;
        width: 100%;
      }

      .content {
        align-items: center;
        display: flex;
        flex-direction: column;
        max-width: 22rem;
        text-align: center;
        width: min(100%, 22rem);
      }

      .logo {
        color: var(--text);
        display: inline-flex;
        margin-bottom: 24px;
      }

      h1 {
        color: var(--text);
        font-size: 2.25rem;
        font-weight: 400;
        line-height: 1.2;
        margin: 0;
        white-space: nowrap;
      }

      p {
        color: var(--muted);
        font-size: 1rem;
        font-weight: 400;
        letter-spacing: -0.13px;
        line-height: 1.2;
        margin: 8px 0 0;
      }

      #countdown {
        color: var(--text);
        font-weight: 750;
      }

      [hidden] {
        display: none;
      }
    </style>
  </head>
  <body>
    <main class="page">
      <section class="content" aria-labelledby="page-title">
        <div class="logo" aria-label="Factory" role="img">${DROID_ICON_SVG}</div>
        <h1 id="page-title">${escape(params.title)}</h1>
        ${params.bodyHtml}
      </section>
    </main>
    ${params.scriptHtml ?? ''}
  </body>
</html>`;
}

function renderAutoClosingPage(title: string, messageHtml = ''): string {
  return renderPage({
    title,
    bodyHtml: `${messageHtml}
        <p id="autoclose">${getCountdownMessageHtml()}</p>
        <p id="safe-to-close" hidden>${escape(
          getI18n().t('common:mcpAuth.closeWindowHint')
        )}</p>`,
    scriptHtml: `<script>
      (function () {
        var remaining = ${OAUTH_CALLBACK_AUTO_CLOSE_SECONDS};
        var countdown = document.getElementById('countdown');
        var autoclose = document.getElementById('autoclose');
        var safeToClose = document.getElementById('safe-to-close');

        function tick() {
          remaining -= 1;
          if (remaining <= 0) {
            window.close();
            if (autoclose) autoclose.hidden = true;
            if (safeToClose) safeToClose.hidden = false;
            return;
          }

          if (countdown) countdown.textContent = String(remaining);
          window.setTimeout(tick, 1000);
        }

        window.setTimeout(tick, 1000);
      })();
    </script>`,
  });
}

export function renderOAuthSuccessPage(): string {
  return renderAutoClosingPage(
    getI18n().t('common:mcpAuth.authorizationSuccessful')
  );
}

/**
 * Page for a redirect this listener hands to a session that decides its
 * outcome, such as one on another machine: the listener cannot tell a genuine
 * result from a mixed-up provider's, so it reports only that it arrived.
 */
export function renderOAuthReceivedPage(): string {
  const i18n = getI18n();
  return renderAutoClosingPage(
    i18n.t('common:mcpAuth.authorizationReceived'),
    `<p>${escape(i18n.t('common:mcpAuth.callbackFinishing'))}</p>`
  );
}

export function renderOAuthErrorPage(message: string): string {
  return renderPage({
    title: getI18n().t('common:mcpAuth.authorizationFailed'),
    bodyHtml: `<p>${escape(message)}</p>`,
  });
}

const SETTLED_FLOW_MESSAGE_KEYS = {
  [SettledOAuthFlowReason.Exchanging]: 'common:mcpAuth.callbackFinishing',
  [SettledOAuthFlowReason.Succeeded]: 'common:mcpAuth.callbackAlreadyCompleted',
  [SettledOAuthFlowReason.Failed]: 'common:mcpAuth.callbackExchangeFailed',
  [SettledOAuthFlowReason.Expired]: 'common:mcpAuth.callbackExpired',
  [SettledOAuthFlowReason.Replaced]: 'common:mcpAuth.callbackReplaced',
  [SettledOAuthFlowReason.Cancelled]: 'common:mcpAuth.callbackCancelled',
} as const satisfies Record<SettledOAuthFlowReason, string>;

/**
 * Page for a redirect whose flow this process no longer holds. `undefined`
 * means it never held it: another Droid process started the flow, or this
 * one restarted since.
 */
export function renderUnmatchedOAuthCallbackPage(
  reason: SettledOAuthFlowReason | undefined
): string {
  const i18n = getI18n();
  // The browser side succeeded for both; only Droid's result differs, and
  // an exchanging flow has no result yet.
  if (
    reason === SettledOAuthFlowReason.Succeeded ||
    reason === SettledOAuthFlowReason.Exchanging
  ) {
    return renderPage({
      title: i18n.t(
        reason === SettledOAuthFlowReason.Succeeded
          ? 'common:mcpAuth.authorizationSuccessful'
          : 'common:mcpAuth.authorizationReceived'
      ),
      bodyHtml: `<p>${escape(i18n.t(SETTLED_FLOW_MESSAGE_KEYS[reason]))}</p>`,
    });
  }
  return renderOAuthErrorPage(
    i18n.t(
      reason
        ? SETTLED_FLOW_MESSAGE_KEYS[reason]
        : 'common:mcpAuth.callbackUnknownFlow'
    )
  );
}
