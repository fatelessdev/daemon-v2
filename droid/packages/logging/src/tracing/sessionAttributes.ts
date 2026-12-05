import {
  SessionOrigin,
  SessionPlatform,
} from '@factory/droid-sdk-core/protocol/session';

import { SessionKind, SpanAttribute } from './enums';

import type {
  DerivedSessionAttribution,
  FactoryCreateSessionSpanParams,
  FactorySessionAttributionParams,
  SessionAttributionPlatform,
} from './types';
import type { Attributes } from '@opentelemetry/api';

/** Origins that represent direct human interaction. */
const USER_ORIGINS = new Set<string>([
  SessionOrigin.Web,
  SessionOrigin.Desktop,
  SessionOrigin.CliTui,
  SessionOrigin.CliExec,
  SessionOrigin.CliAcp,
  SessionOrigin.Ios,
]);

/** Origins that represent external integration triggers. */
const DELEGATION_ORIGINS = new Set<string>([
  SessionOrigin.Slack,
  SessionOrigin.Linear,
  SessionOrigin.MicrosoftTeams,
  SessionOrigin.GoogleChat,
  SessionOrigin.IMessage,
  SessionOrigin.Jira,
  SessionOrigin.SessionsApi,
  SessionOrigin.Api,
  SessionOrigin.Sdk,
]);

/** Origins that represent internal platform automations. */
const AUTOMATION_ORIGINS = new Set<string>([
  SessionOrigin.Automation,
  SessionOrigin.ReadinessRemediation,
  SessionOrigin.ReadinessEvaluation,
  SessionOrigin.WikiGeneration,
  SessionOrigin.WikiCiSetup,
]);

/**
 * Derive session kind from origin and an optional kind hint.
 *
 * The kind hint is used for child sessions (subagent, mission_worker) where
 * the spawning context knows the kind but the origin is inherited from the
 * root ancestor. For top-level sessions the kind is derived from the origin.
 *
 * This is the single source of truth for the derivation rules. Dashboard
 * queries should use the materialized `factory.session.kind` attribute
 * instead of reimplementing this logic.
 */
/** @public */
export function deriveSessionKind(
  origin: SessionOrigin | undefined,
  kindHint: SessionKind | undefined
): SessionKind {
  if (kindHint) return kindHint;
  if (!origin) return SessionKind.User;
  if (USER_ORIGINS.has(origin)) return SessionKind.User;
  if (DELEGATION_ORIGINS.has(origin)) return SessionKind.Delegation;
  if (AUTOMATION_ORIGINS.has(origin)) return SessionKind.Automation;
  return SessionKind.User;
}

/**
 * Returns span attributes for session lineage and classification.
 *
 * Stamps:
 * - `factory.session.parent_id` -- parent session (subagent/worker only)
 * - `factory.session.calling_tool_use_id` -- spawning tool call
 * - `factory.session.kind` -- user | subagent | mission_worker | delegation | automation
 * - `factory.session.origin` -- how the session was created
 */
export function getFactorySessionAttributionAttributes(
  params: FactorySessionAttributionParams
): Attributes {
  const kind =
    params.sessionKind ?? deriveSessionKind(params.sessionOrigin, undefined);
  return {
    ...(params.callingSessionId && {
      [SpanAttribute.FACTORY_SESSION_PARENT_ID]: params.callingSessionId,
    }),
    ...(params.callingToolUseId && {
      [SpanAttribute.FACTORY_SESSION_CALLING_TOOL_USE_ID]:
        params.callingToolUseId,
    }),
    [SpanAttribute.FACTORY_SESSION_KIND]: kind,
    ...(params.sessionOrigin && {
      [SpanAttribute.FACTORY_SESSION_ORIGIN]: params.sessionOrigin,
    }),
  };
}

export function getFactoryCreateSessionSpanAttributes(
  params: FactoryCreateSessionSpanParams
): Attributes {
  return {
    ...(params.sessionId && {
      [SpanAttribute.SESSION_ID]: params.sessionId,
    }),
    ...getFactorySessionAttributionAttributes(params),
  };
}

function mapPlatformToOrigin(
  platform: SessionAttributionPlatform
): SessionOrigin {
  switch (platform) {
    // The Unknown sentinel carries no source information, so treat it the
    // same as an absent platform.
    case undefined:
    case SessionPlatform.Unknown:
      return SessionOrigin.Api;
    case SessionPlatform.Slack:
      return SessionOrigin.Slack;
    case SessionPlatform.Jira:
      return SessionOrigin.Jira;
    case SessionPlatform.Linear:
      return SessionOrigin.Linear;
    case SessionPlatform.MicrosoftTeams:
      return SessionOrigin.MicrosoftTeams;
    case SessionPlatform.GoogleChat:
      return SessionOrigin.GoogleChat;
    case SessionPlatform.IMessage:
      return SessionOrigin.IMessage;
    case SessionPlatform.Api:
      return SessionOrigin.Api;
    case SessionPlatform.SessionsApi:
      return SessionOrigin.SessionsApi;
    case SessionPlatform.Web:
      return SessionOrigin.Web;
    case SessionPlatform.ReadinessRemediation:
      return SessionOrigin.ReadinessRemediation;
    case SessionPlatform.ReadinessEvaluation:
      return SessionOrigin.ReadinessEvaluation;
    case SessionPlatform.Automation:
      return SessionOrigin.Automation;
    case SessionPlatform.WikiGeneration:
      return SessionOrigin.WikiGeneration;
    case SessionPlatform.WikiCISetup:
      return SessionOrigin.WikiCiSetup;
    case SessionPlatform.Tui:
      return SessionOrigin.CliTui;
    case SessionPlatform.Desktop:
      return SessionOrigin.Desktop;
    case SessionPlatform.Acp:
      return SessionOrigin.CliAcp;
    default:
      return SessionOrigin.Automation;
  }
}

/**
 * Whether a session source carries real attribution. An absent platform and
 * the Unknown sentinel both mean "no source," so origin derivation should fall
 * back to a surface/default origin instead of deriving from the platform.
 */
/** @public */
export function isMeaningfulSessionSource(
  source: { platform?: SessionPlatform } | null | undefined
): boolean {
  return (
    source?.platform !== undefined &&
    source.platform !== SessionPlatform.Unknown
  );
}

export function deriveSessionAttributionFromPlatform(
  platform: SessionAttributionPlatform
): DerivedSessionAttribution {
  const sessionOrigin = mapPlatformToOrigin(platform);
  return {
    sessionOrigin,
    sessionKind: deriveSessionKind(sessionOrigin, undefined),
  };
}
