import { appendFileSync, mkdirSync } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { fetch } from '@factory/droid-core/api/fetch';
import { getFactoryTelemetryIngestBaseUrl } from '@factory/utils/environment';

import { LogLevel, TelemetryEventType } from '../enums';
import { MetaError } from '../errors';
import { LogMetadata, LogOptions } from '../metadata/types';
import { MetricLabels } from '../metrics/types';
import { TELEMETRY_INGEST_PATH } from '../tracing/constants';
import {
  TelemetryEvent,
  PrivateAttributes,
  LogToConsoleFunction,
  TelemetryClientConfig,
} from '../types';
import { getTelemetryCorrelationTags, normalizedMetadata } from '../utils';
import { rotateLogFileIfNeeded } from './logRotation';

/** Where web telemetry events are posted, as one `{ events }` JSON body. */
export function getTelemetryIngestUrl(): string {
  return `${getFactoryTelemetryIngestBaseUrl()}${TELEMETRY_INGEST_PATH}`;
}

type WebEvent = { _queuedAt: number; [key: string]: unknown };

type DiskEvent = {
  level: string;
  message: string;
  context: unknown;
  timestamp: string;
};

/**
 * Node.js telemetry client base class.
 * Provides common functionality for event handling, flushing, and logging in Node.js environments.
 * Platform-specific clients should extend this class and override methods as needed.
 */
export abstract class NodeTelemetryClient {
  // Singleton management (subclasses will use this pattern)
  // eslint-disable-next-line no-use-before-define
  protected static instance: NodeTelemetryClient | null = null;

  protected webEvents: WebEvent[] = [];

  protected diskEvents: DiskEvent[] = [];

  /** The batch an asynchronous disk write holds until it lands. */
  private pendingDiskBatch: DiskEvent[] = [];

  protected flushTimeout: NodeJS.Timeout | null = null;

  protected readonly FLUSH_INTERVAL_MS: number = 20000; // Default 20 seconds

  protected readonly MAX_EVENTS_PER_FLUSH: number = 1000;

  /**
   * Cap on each queue of events held while its sink is unreachable or
   * failing, oldest dropped first: the web queue while exports fail, and the
   * disk queue while writes to the log file fail (a full disk fails every one).
   */
  private readonly MAX_QUEUED_EVENTS: number = 5000;

  /** Disk events dropped at the cap and not yet reported in the log file. */
  private droppedDiskEvents: number = 0;

  private readonly MAX_EVENT_AGE_MS: number = 5 * 60 * 1000; // 5 minutes

  private readonly MAX_CONSECUTIVE_FAILURES: number = 3;

  private readonly MAX_BACKOFF_MS: number = 5 * 60 * 1000; // 5 minutes

  private consecutiveFlushFailures: number = 0;

  private isWebFlushInProgress: boolean = false;

  private diskFlush: Promise<void> = Promise.resolve();

  private authTokenGetter: (() => Promise<string | null>) | null = null;

  private webEventSink: ((body: string) => void) | null = null;

  protected logFilePath: string | null = null;

  protected config: TelemetryClientConfig;

  protected alsoLogToConsole: boolean = false;

  private detectedOsName: string | null = null;

  /**
   * High-level initialization method that must be implemented by subclasses.
   * Each subclass should provide its own initialization logic and configuration handling.
   *
   * @throws {MetaError} Always throws - must be implemented by subclass
   */
  public static initialize(..._args: unknown[]): void {
    throw new MetaError(
      'initialize() must be implemented by subclass. NodeTelemetryClient cannot be initialized directly.'
    );
  }

  /**
   * Low-level factory method to create a telemetry client instance.
   * This method ensures the log directory exists before constructing the instance.
   *
   * @internal - Called by subclass `initialize()` methods only.
   */
  protected static async init<
    T extends NodeTelemetryClient,
    C extends { logFilePath: string },
  >(
    this: (new (config: C) => T) & {
      ensureDirectoryExists(filePath: string): Promise<void>;
    },
    config: C
  ): Promise<T> {
    // Ensure directory exists before constructing the instance
    if (config.logFilePath) {
      await this.ensureDirectoryExists(config.logFilePath);
    }
    return new this(config);
  }

  /**
   * Ensure a directory exists (Node.js only).
   * Default implementation using Node.js fs module.
   * Subclasses can override if needed.
   */
  static async ensureDirectoryExists(filePath: string): Promise<void> {
    const logDir = path.dirname(filePath);
    await fs.mkdir(logDir, { recursive: true });
  }

  constructor(config: TelemetryClientConfig) {
    this.config = config;
    if (config.flushIntervalMs) {
      this.FLUSH_INTERVAL_MS = config.flushIntervalMs;
    }
    if (config.maxEventsPerFlush) {
      this.MAX_EVENTS_PER_FLUSH = config.maxEventsPerFlush;
    }
    this.logFilePath = config.logFilePath;
    this.alsoLogToConsole = config.alsoLogToConsole ?? false;
  }

  /**
   * Get platform-specific tags for telemetry events.
   * Override this method in subclasses to add platform-specific tags.
   */
  protected getAdditionalTags(): Record<string, string> {
    return {};
  }

  public setAuthTokenGetter(getter: () => Promise<string | null>): void {
    this.authTokenGetter = getter;
  }

  /**
   * Hands every later web export's body to `sink` instead of posting it to
   * the configured web ingest URL: an exiting process passes its queue to
   * a process that outlives it rather than wait on the network. From then on
   * every flush completes before it returns, since an exiting process cannot
   * count on its event loop coming around again.
   */
  public divertWebEvents(sink: (body: string) => void): void {
    this.webEventSink = sink;
  }

  /**
   * Append content to a file (Node.js only).
   * Default implementation using Node.js fs module.
   * Subclasses can override if needed.
   *
   * Rotates the file in-place when it exceeds the configured size cap so
   * long-running daemons cannot fill the disk with a single log file.
   */
  protected async appendToFile(
    filePath: string,
    content: string
  ): Promise<void> {
    await rotateLogFileIfNeeded(filePath, {
      maxBytesPerFragment: this.config.logRotationMaxBytesPerFragment,
      maxDays: this.config.logRotationMaxDays,
      maxTotalBytes: this.config.logRotationMaxTotalBytes,
      onError: this.config.logRotationOnError,
    });
    await fs.appendFile(filePath, content);
  }

  /**
   * Get OS name with caching.
   * Default implementation using Node.js os module.
   * Subclasses can override if needed.
   */
  protected getOsName(): string {
    if (this.detectedOsName) return this.detectedOsName;
    this.detectedOsName = `${os.platform()} ${os.release()}`;
    return this.detectedOsName;
  }

  /**
   * Set the log file path for disk logging
   */
  public setLogFilePath(logFilePath: string | null): void {
    this.logFilePath = logFilePath;
  }

  /**
   * Get web events for processing
   */
  public getWebEvents(): WebEvent[] {
    return this.webEvents;
  }

  /**
   * Set web events after processing
   */
  public setWebEvents(events: WebEvent[]): void {
    this.webEvents = events;
  }

  /**
   * Get disk events for processing
   */
  public getDiskEvents(): DiskEvent[] {
    return this.diskEvents;
  }

  /**
   * Clear disk events after processing
   */
  public clearDiskEvents(): void {
    this.diskEvents = [];
  }

  /**
   * Schedule next flush manually
   */
  public scheduleNextFlushPublic(): void {
    this.scheduleNextFlush();
  }

  /**
   * Format a disk event for logging
   */
  protected static formatDiskEvent(diskEvent: DiskEvent): string {
    const { level, message, context, timestamp } = diskEvent;
    const contextStr = context ? ` | Context: ${JSON.stringify(context)}` : '';
    return `[${timestamp}] ${level.toUpperCase()}: ${message}${contextStr}`;
  }

  /**
   * The log file text for `batch`, led by a notice of the `dropped` events
   * that never reached the file.
   */
  private static formatDiskBatch(
    batch: readonly DiskEvent[],
    dropped: number
  ): string {
    const events: readonly DiskEvent[] =
      dropped > 0
        ? [
            {
              level: LogLevel.WARN,
              message:
                'Dropped log events while the log file could not be written',
              context: { count: dropped },
              timestamp: new Date().toISOString(),
            },
            ...batch,
          ]
        : batch;
    return `${events.map((event) => NodeTelemetryClient.formatDiskEvent(event)).join('\n')}\n`;
  }

  /**
   * Add an event to the telemetry queue
   */
  protected async addEvent(
    event: TelemetryEvent,
    skipWebTelemetry: boolean = false,
    skipDiskLogging: boolean = false
  ): Promise<void> {
    const clientTimestamp = new Date();

    const combinedAttributes: PrivateAttributes = {
      ...event.attributes,
      clientTimestampMs: clientTimestamp.getTime(),
      clientPath: this.config.clientPath,
      isClientMetric:
        event.type === TelemetryEventType.METRIC ? true : undefined,
      isClientLog: event.type === TelemetryEventType.LOG ? true : undefined,
      clientPlatform: this.config.clientPlatform,
    };

    const tags: Record<string, string> = {
      ...(combinedAttributes.tags || {}),
    };

    const hasSnapshotTags =
      combinedAttributes.tags &&
      Object.keys(combinedAttributes.tags).length > 0;

    // Add platform-specific tags only when no snapshot tags were attached at emission time
    if (!hasSnapshotTags) {
      const additionalTags = this.getAdditionalTags();
      // Do not overwrite any existing tags (e.g. from explicit metadata)
      for (const [key, value] of Object.entries(additionalTags)) {
        if (tags[key] === undefined) {
          tags[key] = value;
        }
      }
    }

    // CI and eval trials are process-owned, even when tags were snapshotted or
    // supplied by callers.
    if (this.config.isCi) tags.ci = 'true';
    else delete tags.ci;
    if (this.config.isEvaluationTrial) tags.evaluation = 'true';
    else delete tags.evaluation;
    combinedAttributes.tags = tags;

    // Only add to web events if web telemetry is not skipped
    if (!skipWebTelemetry) {
      // Cap queue size by dropping oldest events
      if (this.webEvents.length >= this.MAX_QUEUED_EVENTS) {
        this.webEvents.splice(
          0,
          this.webEvents.length - this.MAX_QUEUED_EVENTS + 1
        );
      }

      this.webEvents.push({
        ...event,
        attributes: combinedAttributes,
        _queuedAt: Date.now(),
      });
    }

    // Events marked skipDiskLogging are remote-telemetry-only: they must not
    // land in the customer-readable local log file or the console echo.
    const diskEvent = {
      level: event.level || 'info',
      message: event.message || '',
      context: event.attributes,
      timestamp: clientTimestamp.toISOString(),
    };
    if (!skipDiskLogging) {
      this.diskEvents.push(diskEvent);
    }

    // If skipWebTelemetry is true, force an immediate flush to disk only
    if (skipWebTelemetry) {
      await this.flushToDisk();
    } else if (!this.flushTimeout) {
      // Only schedule a flush if one isn't already scheduled
      this.scheduleNextFlush();
    }

    if (this.alsoLogToConsole && !skipDiskLogging) {
      // eslint-disable-next-line no-console
      console.log(
        `${diskEvent.level.toUpperCase()}: ${diskEvent.message}`,
        combinedAttributes
      );
    }
  }

  /**
   * Schedule the next flush operation with exponential backoff on repeated failures.
   */
  protected scheduleNextFlush(): void {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
    }

    const backoffDelay =
      this.consecutiveFlushFailures > 0
        ? Math.min(
            this.FLUSH_INTERVAL_MS * 2 ** this.consecutiveFlushFailures,
            this.MAX_BACKOFF_MS
          )
        : this.FLUSH_INTERVAL_MS;

    this.flushTimeout = setTimeout(() => {
      this.flushTimeout = null;
      void this.flush(false);
    }, backoffDelay);
  }

  /**
   * Force a flush operation. Resolves once every disk event queued before the
   * call has had a disk write attempt, even while an earlier web export is
   * still in flight; a failed write requeues its batch.
   */
  public async forceFlush(): Promise<void> {
    if (this.flushTimeout) {
      clearTimeout(this.flushTimeout);
      this.flushTimeout = null;
    }
    await this.flush(true);
  }

  private async flush(flushAll: boolean): Promise<void> {
    if (this.webEventSink) {
      this.divertQueuedWebEvents(this.webEventSink);
      this.writeDiskEventsSync();
      return;
    }
    await this.flushToDisk();
    // A web export can wait on the network indefinitely, so it gates only other
    // web exports; the local log must never wait behind it.
    if (this.isWebFlushInProgress) return;
    this.isWebFlushInProgress = true;
    try {
      await this.flushToWeb(flushAll);
    } finally {
      this.isWebFlushInProgress = false;
    }
  }

  /**
   * Flush events to disk. Write attempts are serialized, so the returned
   * promise settles only after every earlier attempt, in queue order.
   */
  protected flushToDisk(): Promise<void> {
    this.diskFlush = this.diskFlush.then(() => this.writeDiskEvents());
    return this.diskFlush;
  }

  private async writeDiskEvents(): Promise<void> {
    if (!this.logFilePath || this.diskEvents.length === 0) return;

    // Detach the batch before awaiting so events logged during the write stay
    // queued for the next flush instead of being cleared with this batch.
    const batch = this.diskEvents;
    const dropped = this.droppedDiskEvents;
    this.diskEvents = [];
    this.pendingDiskBatch = batch;

    try {
      // Ensure directory exists using the static method of the concrete subclass
      await // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- accessing static method via this.constructor for polymorphism; TS can't narrow Function to concrete class
      (this.constructor as typeof NodeTelemetryClient).ensureDirectoryExists(
        this.logFilePath
      );

      await this.appendToFile(
        this.logFilePath,
        NodeTelemetryClient.formatDiskBatch(batch, dropped)
      );
      // A synchronous write that took the batch over reported the drops too.
      if (this.pendingDiskBatch === batch) this.droppedDiskEvents -= dropped;
    } catch (error) {
      NodeTelemetryClient.warnDiskFlushFailed(error);
      // A synchronous write that took the batch over already wrote it.
      if (this.pendingDiskBatch === batch) {
        this.requeueDiskEvents(batch);
      }
    } finally {
      if (this.pendingDiskBatch === batch) this.pendingDiskBatch = [];
    }
  }

  private requeueDiskEvents(batch: readonly DiskEvent[]): void {
    const events = batch.concat(this.diskEvents);
    const excess = events.length - this.MAX_QUEUED_EVENTS;
    if (excess > 0) {
      events.splice(0, excess);
      this.droppedDiskEvents += excess;
    }
    this.diskEvents = events;
  }

  /**
   * Writes every disk event not yet on disk before returning, a pending
   * asynchronous write's batch included: should that write still land, its
   * lines appear twice rather than never. Rotation waits for the next
   * asynchronous write, so the write is a single append. A failed write
   * requeues its batch like an asynchronous one, so pending drops always
   * lead a queued batch and a later write reports them.
   */
  private writeDiskEventsSync(): void {
    if (!this.logFilePath) return;
    const batch = this.pendingDiskBatch.concat(this.diskEvents);
    this.pendingDiskBatch = [];
    this.diskEvents = [];
    if (batch.length === 0) return;
    const dropped = this.droppedDiskEvents;
    try {
      mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      appendFileSync(
        this.logFilePath,
        NodeTelemetryClient.formatDiskBatch(batch, dropped)
      );
      this.droppedDiskEvents -= dropped;
    } catch (error) {
      NodeTelemetryClient.warnDiskFlushFailed(error);
      this.requeueDiskEvents(batch);
    }
  }

  private static warnDiskFlushFailed(error: unknown): void {
    // eslint-disable-next-line no-console -- Cannot use log functions inside the logging infrastructure (infinite recursion)
    console.warn('Error flushing telemetry events to disk:', error);
  }

  private divertQueuedWebEvents(sink: (body: string) => void): void {
    const events = this.takeExportableWebEvents(true);
    if (events.length === 0) return;
    sink(JSON.stringify({ events }));
    this.webEvents = this.webEvents.slice(events.length);
  }

  /**
   * The queued web events an export may send now, oldest first. None while
   * web telemetry is disabled, which drops the queue, or deferred, which
   * holds it.
   */
  private takeExportableWebEvents(flushAll: boolean): WebEvent[] {
    if (this.config.isWebTelemetryDisabled?.()) {
      // Web telemetry suppressed (e.g. CLI airgap mode). Drop the queue
      // so it doesn't grow unboundedly while disk logging continues.
      this.webEvents = [];
      return [];
    }
    // Evict stale events before attempting to send, or while held
    const now = Date.now();
    this.webEvents = this.webEvents.filter(
      (event) => now - event._queuedAt < this.MAX_EVENT_AGE_MS
    );
    if (this.config.isWebTelemetryDeferred?.()) {
      // Unreferenced so a held queue never keeps the process alive; a process
      // that exits while deferred discards what it holds.
      if (this.webEvents.length > 0 && !this.flushTimeout) {
        this.flushTimeout = setTimeout(() => {
          this.flushTimeout = null;
          void this.flush(false);
        }, this.FLUSH_INTERVAL_MS);
        this.flushTimeout.unref?.();
      }
      return [];
    }
    return flushAll
      ? [...this.webEvents]
      : this.webEvents.slice(0, this.MAX_EVENTS_PER_FLUSH);
  }

  /**
   * Flush events to web
   */
  protected async flushToWeb(flushAll: boolean = false): Promise<void> {
    const eventsToSend = this.takeExportableWebEvents(flushAll);
    if (eventsToSend.length === 0) return;

    let sendSucceeded = false;

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      if (this.authTokenGetter) {
        try {
          const token = await this.authTokenGetter();
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
        } catch (error) {
          // eslint-disable-next-line no-console -- logging infra can't use log fns (recursion)
          console.warn('Failed to get auth token for telemetry:', error);
        }
        // A token refresh can outlast an opt-out made while it was in flight.
        if (this.config.isWebTelemetryDisabled?.()) {
          this.webEvents = [];
          return;
        }
      }

      const url = (this.config.getWebIngestUrl ?? getTelemetryIngestUrl)();
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: eventsToSend }),
      });

      if (!response.ok) {
        throw new MetaError('Failed to flush telemetry events');
      }

      sendSucceeded = true;
    } catch (error) {
      // DO NOT log to Sentry or Axiom if this fails. The noise is too high and calling log will recurse.
      // eslint-disable-next-line no-console -- Cannot use log functions inside the logging infrastructure (infinite recursion)
      console.warn('Error flushing telemetry events to web:', error);
    }

    if (sendSucceeded) {
      this.consecutiveFlushFailures = 0;
      this.webEvents = this.webEvents.filter(
        (event) => !eventsToSend.includes(event)
      );
    } else {
      this.consecutiveFlushFailures++;

      // After too many consecutive failures, drop all events to break the retry storm
      if (this.consecutiveFlushFailures >= this.MAX_CONSECUTIVE_FAILURES) {
        this.webEvents = [];
        this.consecutiveFlushFailures = 0;
        return;
      }
    }

    // If there are still events to send, schedule another flush (with backoff)
    if (this.webEvents.length > 0) {
      this.scheduleNextFlush();
    }
  }

  /**
   * Add a metric event
   * DO NOT CALL THIS METHOD DIRECTLY, use `Metrics.*` methods instead
   */
  public async addMetric_INTERNAL_USE_ONLY(
    name: string,
    value: number,
    labels: MetricLabels = {}
  ): Promise<void> {
    // Snapshot platform-specific tags at metric emission time to avoid races with mutable client state
    const additionalTags = this.getAdditionalTags();

    const existingTags = labels.tags || {};
    const mergedTags =
      Object.keys(additionalTags).length || Object.keys(existingTags).length
        ? { ...additionalTags, ...existingTags }
        : undefined;

    const attributes: MetricLabels = {
      ...labels,
    };

    if (mergedTags) {
      attributes.tags = mergedTags;
    }

    await this.addEvent({
      type: TelemetryEventType.METRIC,
      name,
      value,
      attributes,
    });
  }

  /**
   * Add a log event
   * DO NOT CALL THIS METHOD DIRECTLY, use `logInfo`, `logWarn`, or `logError` instead
   */
  public async addLog_INTERNAL_USE_ONLY(
    level: LogLevel,
    message: string,
    metadata: LogMetadata = {},
    options: LogOptions = {}
  ): Promise<void> {
    // Snapshot platform-specific tags at log time to avoid races with mutable client state
    const additionalTags = this.getAdditionalTags();

    // Tags may be present from PrivateAttributes (extends MetricLabels) even though metadata is typed as LogMetadata
    const existingTags: Record<string, string> =
      'tags' in metadata &&
      typeof metadata.tags === 'object' &&
      metadata.tags !== null
        ? { ...metadata.tags }
        : {};
    Object.assign(
      existingTags,
      getTelemetryCorrelationTags(options.traceContext)
    );

    const mergedTags =
      Object.keys(additionalTags).length || Object.keys(existingTags).length
        ? { ...additionalTags, ...existingTags }
        : undefined;

    const metadataWithTags: Record<string, unknown> = {
      ...metadata,
    };

    if (mergedTags) {
      // Stored under `tags` so downstream telemetry (Axiom, Sentry) can treat them as labels
      metadataWithTags.tags = mergedTags;
    }

    // Normalize metadata to serialize Error objects and filter undefined values
    const normalized = normalizedMetadata(metadataWithTags);

    // Pass skipWebTelemetry/skipDiskLogging from options to addEvent
    await this.addEvent(
      {
        type: TelemetryEventType.LOG,
        level,
        message,
        attributes: normalized || {},
      },
      options.skipWebTelemetry === true,
      options.skipDiskLogging === true
    );
  }

  /**
   * Get the log function bound to this instance
   * This is what gets passed to loggingConfig
   */
  public getLogFunction(): LogToConsoleFunction {
    return (level, message, metadata, options) => {
      // Use void to explicitly ignore the promise
      void this.addLog_INTERNAL_USE_ONLY(level, message, metadata, options);
    };
  }
}
