import { appendFileSync } from 'node:fs';

import { Metrics, type MetricLabels } from '@factory/logging';

import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { hasAltFamily } from '@/keyboard/keyEventMatcher';
import type { KeyEvent, KeyModifiers } from '@/keyboard/types';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { INPUT_LATENCY_CAPTURE_PATH_ENV } from '@/utils/constants';
import { getCliRuntimeMetricLabels } from '@/utils/startupLatency';
import type { InputLatencyMetricBatch } from '@/utils/types';

const FLUSH_INTERVAL_MS = 1_000;
const MAX_SAMPLES_PER_BATCH = 50;
const INPUT_LATENCY_BATCH_SCHEMA_VERSION = 1;
const capturePath = process.env[INPUT_LATENCY_CAPTURE_PATH_ENV];

type InputKind =
  | 'standard'
  | 'at'
  | 'slash'
  | 'navigation'
  | 'paste'
  | 'mouse'
  | 'control';

interface Batch {
  metric: string;
  labels: MetricLabels;
  values: number[];
}

const batches = new Map<string, Batch>();
const capturedBatches: InputLatencyMetricBatch[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function getBatchKey(metric: string, labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  return `${metric}:${JSON.stringify(entries)}`;
}

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((pct / 100) * sorted.length) - 1
  );
  return sorted[index] ?? 0;
}

function flushBatch(batch: Batch): void {
  if (batch.values.length === 0) return;
  const value = percentile(batch.values, 95);
  const labels = {
    ...batch.labels,
    aggregation: 'batch_p95',
    count: batch.values.length,
  };
  Metrics.addToCounter(batch.metric, value, labels);

  if (capturePath === undefined || capturePath.length === 0) {
    return;
  }
  const capturedBatch: InputLatencyMetricBatch = {
    schemaVersion: INPUT_LATENCY_BATCH_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    metric: batch.metric,
    value,
    labels,
  };
  capturedBatches.push(capturedBatch);
}

function flushCapturedBatches(): void {
  if (capturedBatches.length === 0) return;
  if (capturePath === undefined || capturePath.length === 0) {
    capturedBatches.length = 0;
    return;
  }
  const pendingBatches = capturedBatches.splice(0);
  appendFileSync(
    capturePath,
    `${pendingBatches.map((entry) => JSON.stringify(entry)).join('\n')}\n`
  );
}

export function flushInputLatencyMetrics(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  for (const batch of batches.values()) {
    flushBatch(batch);
  }
  batches.clear();
  flushCapturedBatches();
}

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushInputLatencyMetrics();
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function getStartupAgeBucket(): string {
  const ageMs = getAgentProcessHost().uptimeMs();
  if (ageMs < 5_000) return '0_5s';
  if (ageMs < 20_000) return '5_20s';
  return '20s_plus';
}

export function recordInputLatency(
  metric: string,
  durationMs: number,
  labels: MetricLabels = {}
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const fullLabels = {
    ...getCliRuntimeMetricLabels(),
    startupAgeBucket: getStartupAgeBucket(),
    ...labels,
  };
  const key = getBatchKey(metric, fullLabels);
  let batch = batches.get(key);
  if (!batch) {
    batch = { metric, labels: fullLabels, values: [] };
    batches.set(key, batch);
  }
  batch.values.push(durationMs);
  if (batch.values.length >= MAX_SAMPLES_PER_BATCH) {
    batches.delete(key);
    flushBatch(batch);
    flushCapturedBatches();
  } else {
    scheduleFlush();
  }
}

export function recordInputPerformanceSample(
  metric: string,
  value: number,
  labels: MetricLabels = {}
): void {
  recordInputLatency(metric, value, labels);
}

export function getQueryLengthBucket(query: string): string {
  const length = query.length;
  if (length === 0) return '0';
  if (length <= 2) return '1_2';
  if (length <= 5) return '3_5';
  return '6_plus';
}

export function getResultCountBucket(count: number): string {
  if (count === 0) return '0';
  if (count <= 5) return '1_5';
  if (count <= 20) return '6_20';
  if (count <= 100) return '21_100';
  return '100_plus';
}

export function getRowCountBucket(count: number): string {
  if (count <= 1) return '0_1';
  if (count <= 3) return '2_3';
  if (count <= 6) return '4_6';
  if (count <= 10) return '7_10';
  if (count <= 20) return '11_20';
  if (count <= 40) return '21_40';
  return '40_plus';
}

const NAVIGATION_KEYS: ReadonlySet<NamedKey> = new Set([
  NamedKey.UpArrow,
  NamedKey.DownArrow,
  NamedKey.LeftArrow,
  NamedKey.RightArrow,
  NamedKey.PageUp,
  NamedKey.PageDown,
  NamedKey.Home,
  NamedKey.End,
]);

const CONTROL_KEYS: ReadonlySet<NamedKey> = new Set([
  NamedKey.Tab,
  NamedKey.Return,
  NamedKey.Escape,
  NamedKey.Backspace,
  NamedKey.Delete,
]);

function isControlChord(modifiers: KeyModifiers): boolean {
  return modifiers.ctrl || hasAltFamily(modifiers);
}

export function classifyKeyEvent(event: KeyEvent): InputKind {
  if (event.kind === KeyEventKind.Paste) return 'paste';
  if (event.kind === KeyEventKind.Mouse) return 'mouse';
  if (event.kind === KeyEventKind.Character) {
    if (event.char === '@') return 'at';
    if (event.char === '/') return 'slash';
    return isControlChord(event.modifiers) ? 'control' : 'standard';
  }
  if (NAVIGATION_KEYS.has(event.key)) return 'navigation';
  return CONTROL_KEYS.has(event.key) || isControlChord(event.modifiers)
    ? 'control'
    : 'standard';
}
