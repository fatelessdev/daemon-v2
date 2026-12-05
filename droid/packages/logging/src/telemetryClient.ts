import { ClientType } from '@factory/common/shared';
import {
  FACTORY_CLIENT_HEADER,
  FACTORY_CLIENT_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import { isTestEnvironment } from '@factory/environment';

import { LogLevel, TelemetryEventType } from './enums';
import { MetaError, ResponseError } from './errors';
import { getGithubSha } from './loggerConfig';
import { LogMetadata } from './metadata/types';
import { MetricLabels } from './metrics/types';
import { getSentryAdapter, isSentryEnabled } from './sentry';
import { getTelemetryIngestBaseUrl } from './telemetryEnvironment';
import { TELEMETRY_INGEST_PATH } from './tracing/constants';

import type {
  PrivateAttributes,
  TelemetryClientRoute,
  TelemetryEvent,
} from './types';

// IMPORTANT: THIS IS A LOW LEVEL CLASS. DO NOT CALL METRICS OR LOG HERE OR IT WILL RECURSIVELY CALL ITSELF FOREVER
// ONLY USE console.log() to log messages in this class
export class TelemetryClient {
  private static readonly GITHUB_SHA_TAG = 'clientVersion';

  private static events: unknown[] = [];

  private static flushTimeout: NodeJS.Timeout | null = null;

  private static isInitialized: boolean = false;

  private static isFlushInProgress: boolean = false;

  private static readonly FLUSH_INTERVAL_MS: number = 2000; // 2 seconds

  private static readonly MAX_EVENTS_PER_FLUSH: number = 100;

  /** Bound on events held while web telemetry is deferred; the oldest go first. */
  private static readonly MAX_DEFERRED_EVENTS: number = 1000;

  private static hostname: string;

  // Optional function to get access token for authenticated telemetry requests
  private static accessTokenGetter: (() => Promise<string | null>) | null =
    null;

  private static webTelemetryDisabledGetter: (() => boolean) | null = null;

  private static webTelemetryDeferredGetter: (() => boolean) | null = null;

  private static clientRouteGetter:
    | (() => TelemetryClientRoute | undefined)
    | null = null;

  private static hasReportedClientRouteFailure = false;

  private static isCi = false;

  /** Configure runtime CI before emitting browser events, never from build-time env. */
  public static setCi(isCi: boolean): void {
    this.isCi = isCi;
  }

  /**
   * Set a function that returns the current access token.
   * This allows the TelemetryClient to send authenticated requests
   * so the backend can associate events with the user.
   */
  public static setAccessTokenGetter(
    getter: () => Promise<string | null>
  ): void {
    this.accessTokenGetter = getter;
  }

  /**
   * Set a function that disables browser web telemetry flushes.
   * Disk logging is Node-only, so browser callers use this to drop queued
   * events without making network requests in restricted runtimes. With no
   * getter set, test runs drop their events.
   */
  public static setWebTelemetryDisabledGetter(
    getter: (() => boolean) | null
  ): void {
    this.webTelemetryDisabledGetter = getter;
  }

  /**
   * Set a function that holds queued web events instead of sending them,
   * checked after the disabled getter. Held events stay queued (bounded by
   * `MAX_DEFERRED_EVENTS`) and go out on a later flush once it returns false.
   */
  public static setWebTelemetryDeferredGetter(
    getter: (() => boolean) | null
  ): void {
    this.webTelemetryDeferredGetter = getter;
  }

  /**
   * Set a function that returns the route the app is on. Events take
   * `clientPath` and the `sessionId` tag from it and never read
   * `window.location`: a web URL holds route values such as a repository
   * name, and under desktop hash routing its pathname is where the app's
   * files sit on the user's disk. With no getter, or no route, `clientPath`
   * is `unknown`.
   */
  public static setClientRouteGetter(
    getter: (() => TelemetryClientRoute | undefined) | null
  ): void {
    this.clientRouteGetter = getter;
    this.hasReportedClientRouteFailure = false;
  }

  private static getClientRoute(): TelemetryClientRoute | undefined {
    try {
      return this.clientRouteGetter?.();
    } catch (error) {
      // Once per getter, so a getter that keeps failing leaves one trace
      // rather than one per event. Only the error's name: its message can
      // hold the URL the getter was reading.
      if (!this.hasReportedClientRouteFailure) {
        this.hasReportedClientRouteFailure = true;
        getSentryAdapter()?.addBreadcrumb({
          type: 'warn',
          level: 'warning',
          category: 'telemetry',
          message: 'Telemetry route getter failed',
          data: {
            errorName: error instanceof Error ? error.name : typeof error,
          },
        });
      }
      return undefined;
    }
  }

  private static isWebTelemetryDeferred(): boolean {
    try {
      return this.webTelemetryDeferredGetter?.() === true;
    } catch {
      return false;
    }
  }

  /** Keeps the queue for a later flush, trimmed to its deferred bound. */
  private static holdDeferredEvents(): void {
    if (this.events.length > this.MAX_DEFERRED_EVENTS) {
      this.events = this.events.slice(-this.MAX_DEFERRED_EVENTS);
    }
    this.scheduleNextFlush();
  }

  private static isWebTelemetryDisabled(): boolean {
    try {
      // The dev ingest writes to the same Axiom datasets as production, so
      // unit tests that load the real client (jsdom) would add rows next to
      // real ones. Kept on the class so a re-import after vi.resetModules()
      // gets it too.
      return this.webTelemetryDisabledGetter
        ? this.webTelemetryDisabledGetter() === true
        : isTestEnvironment();
    } catch {
      return false;
    }
  }

  private static initialize(): void {
    if (this.isInitialized) {
      return;
    }

    this.isInitialized = true;

    // Add event listener for page unload to ensure events are sent
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', () => {
        void this.flush();
        this.cleanup();
      });
    }
  }

  private static cleanup(): void {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }
    this.isInitialized = false;
  }

  private static getGithubShaFromEvent(event: unknown): string | undefined {
    if (!event || typeof event !== 'object') {
      return undefined;
    }

    const attributes = Reflect.get(event, 'attributes');
    if (!attributes || typeof attributes !== 'object') {
      return undefined;
    }

    const tags = Reflect.get(attributes, 'tags');
    if (!tags || typeof tags !== 'object') {
      return undefined;
    }

    const candidate = Reflect.get(tags, this.GITHUB_SHA_TAG);
    if (typeof candidate !== 'string') {
      return undefined;
    }

    return candidate.trim() || undefined;
  }

  private static getGithubShaFromEvents(events: unknown[]): string | undefined {
    for (const event of events) {
      const githubSha = this.getGithubShaFromEvent(event);
      if (githubSha) {
        return githubSha;
      }
    }

    return undefined;
  }

  private static addEvent(event: TelemetryEvent): void {
    // Require a real DOM, not just a `window` global: Node-side dev tooling
    // can polyfill `window` onto the process (e.g. Ink's react-devtools
    // integration when DEV=true). Without this guard such a process would
    // self-initialize this browser client and buffer events into a queue
    // that never flushes correctly, silently swallowing telemetry.
    if (
      typeof window === 'undefined' ||
      typeof window.document === 'undefined'
    ) {
      throw new MetaError(
        'TelemetryClient can only be used in a real browser environment (window.document must exist)'
      );
    }

    if (!this.isInitialized) {
      this.initialize();
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/consistent-type-assertions -- window.electronAPI is injected by Electron preload; no global type declaration available
    const isDesktop = Boolean((window as any)?.electronAPI);
    const clientRoute = this.getClientRoute();

    const combinedAttributes: PrivateAttributes = {
      ...event.attributes,
      clientTimestampMs: Date.now(),
      clientPath: clientRoute?.template || 'unknown',
      isClientMetric:
        event.type === TelemetryEventType.METRIC ? true : undefined,
      isClientLog: event.type === TelemetryEventType.LOG ? true : undefined,
      clientPlatform: isDesktop ? 'desktop' : 'web',
    };

    const clientType = isDesktop ? ClientType.WebDesktop : ClientType.WebApp;

    const tags: Record<string, string> = {
      ...combinedAttributes.tags,
      clientType,
    };

    // eslint-disable-next-line factory/no-direct-process-env -- Browser telemetry client uses Vite build-time env vars (VITE_*)
    const environment = process.env.VITE_VERCEL_ENV;
    if (environment) {
      tags.environment = environment;
    }

    // eslint-disable-next-line factory/no-direct-process-env -- Browser telemetry client uses Vite build-time env vars (VITE_*)
    const githubSha = getGithubSha() ?? process.env.GITHUB_SHA;
    if (githubSha) {
      tags[this.GITHUB_SHA_TAG] = githubSha;
    }

    // Web events have always carried their page's session as the tag that
    // session lookups and metric cohorts filter on. Desktop events carried
    // none, and the metrics export lets a tag win over a field, so a desktop
    // metric that names its own session, such as a worker's metric sent from
    // its host session's page, keeps it rather than taking the page's.
    const sessionId = clientRoute?.sessionId;
    const keepsNamedSession =
      isDesktop &&
      event.type === TelemetryEventType.METRIC &&
      (combinedAttributes.sessionId !== undefined ||
        tags.sessionId !== undefined);
    if (sessionId && !keepsNamedSession) {
      tags.sessionId = sessionId;
    }

    if (this.isCi) tags.ci = 'true';
    else delete tags.ci;
    combinedAttributes.tags = tags;

    this.events.push({
      ...event,
      attributes: combinedAttributes,
    });

    // Only schedule a flush if one isn't already scheduled
    if (!this.flushTimeout) {
      this.scheduleNextFlush();
    }
  }

  // DO NOT CALL THIS METHOD DIRECTLY, use `Metrics.*` methods instead
  public static addMetric_INTERNAL_USE_ONLY(
    name: string,
    value: number,
    labels?: MetricLabels
  ): void {
    this.addEvent({
      type: TelemetryEventType.METRIC,
      name,
      value,
      attributes: labels ?? {},
    });
  }

  // DO NOT CALL THIS METHOD DIRECTLY, use `logInfo`, `logWarn`, or `logError` instead
  public static addLog_INTERNAL_USE_ONLY(
    level: LogLevel,
    message: string,
    metadata?: LogMetadata
  ): void {
    this.addEvent({
      type: TelemetryEventType.LOG,
      level,
      message,
      attributes: metadata ?? {},
    });
  }

  /**
   * Schedule the next flush operation
   */
  private static scheduleNextFlush(): void {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
    }

    this.flushTimeout = setTimeout(() => {
      void this.flush();
    }, this.FLUSH_INTERVAL_MS);
  }

  /**
   * Flush events to the server
   * @returns Promise that resolves when the flush is complete
   */
  public static async flush(): Promise<void> {
    // Clear the timeout since we're flushing now
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }

    if (this.events.length === 0 || this.isFlushInProgress) {
      return;
    }

    if (this.isWebTelemetryDisabled()) {
      this.events = [];
      return;
    }
    if (this.isWebTelemetryDeferred()) {
      this.holdDeferredEvents();
      return;
    }

    this.isFlushInProgress = true;
    const eventsToSend = this.events.slice(0, this.MAX_EVENTS_PER_FLUSH);

    try {
      const githubSha =
        getGithubSha() ?? this.getGithubShaFromEvents(eventsToSend);

      // Build headers, optionally including auth token
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/consistent-type-assertions -- window.electronAPI is injected by Electron preload; no global type declaration available
        [FACTORY_CLIENT_HEADER]: (window as any)?.electronAPI
          ? ClientType.WebDesktop
          : ClientType.WebApp,
        ...(githubSha && {
          [FACTORY_CLIENT_VERSION]: githubSha,
        }),
      };

      if (this.accessTokenGetter) {
        try {
          const token = await this.accessTokenGetter();
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
        } catch (error) {
          // eslint-disable-next-line no-console -- logging infra can't use log fns (recursion)
          console.warn('Failed to get auth token for telemetry:', error);
        }
        // A token refresh can outlast an opt-out made while it was in flight.
        if (this.isWebTelemetryDisabled()) {
          this.events = [];
          this.isFlushInProgress = false;
          return;
        }
        if (this.isWebTelemetryDeferred()) {
          this.isFlushInProgress = false;
          this.holdDeferredEvents();
          return;
        }
      }

      const response = await fetch(
        `${getTelemetryIngestBaseUrl()}${TELEMETRY_INGEST_PATH}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ events: eventsToSend }),
        }
      );

      if (!response.ok) {
        throw new ResponseError(
          'Failed to flush telemetry events',
          response.status
        );
      }

      // Only remove events that were successfully sent
      this.events = this.events.filter(
        (event) => !eventsToSend.includes(event)
      );
      this.isFlushInProgress = false;

      // If there are still events to send, schedule another flush
      if (this.events.length > 0) {
        this.scheduleNextFlush();
      }
    } catch (error) {
      this.isFlushInProgress = false;

      // Schedule another attempt since an error occurred
      this.scheduleNextFlush();

      if (isSentryEnabled()) {
        const adapter = getSentryAdapter();
        // Check if this is a 4xx client error (expected) vs 5xx server error or network error (unexpected)
        const statusCode =
          error instanceof ResponseError ? error.statusCode : undefined;

        adapter?.addBreadcrumb({
          type: 'warn',
          level: 'warning',
          category: 'telemetry',
          message: 'Error flushing telemetry events',
          data: {
            error: error instanceof Error ? error.message : String(error),
            statusCode,
          },
        });
      }
    }
  }
}
