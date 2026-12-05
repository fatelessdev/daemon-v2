import { isDeepStrictEqual } from 'node:util';

import { scriptPathKey } from '@factory/droid-core/tools/utils';
import { logWarn } from '@factory/logging';
import { canonicalJsonStringify } from '@factory/utils/json';
import { truncateString } from '@factory/utils/text';

import { agentEventBus, AgentEvent } from '@/events/AgentEventBus';
import {
  ORACLE_MEMO_LIMIT,
  ORACLE_PREFIX_INTERVAL_MS,
  ORACLE_STATE_ROW_LIMIT,
  ORACLE_STATE_STRING_LIMIT,
} from '@/repl/constants';
import type { ReplToolBinding } from '@/repl/protocol/types';
import { runScriptOracle } from '@/repl/scriptOracleRun';
import type { ScriptOracleContext, ScriptOracleResult } from '@/repl/types';
import { createChangeSignal } from '@/utils/changeSignal';

import type {
  ScriptOracleRow,
  ScriptOracleState,
} from '@factory/droid-sdk-core/protocol/sessionV2';

function capStrings(value: Record<string, unknown>): Record<string, unknown> {
  const cap = (item: unknown): unknown => {
    if (typeof item === 'string') {
      return item.length > ORACLE_STATE_STRING_LIMIT
        ? `${truncateString(item, ORACLE_STATE_STRING_LIMIT)}\u2026`
        : item;
    }
    if (Array.isArray(item)) return item.map(cap);
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [key, cap(entry)])
      );
    }
    return item;
  };
  return cap(value) as Record<string, unknown>;
}

/** Resolve a call's path through the run's bindings; undefined for a path the run cannot call. */
export function boundBinding<Binding extends ReplToolBinding>(
  bindings: readonly Binding[]
): (path: readonly string[]) => Binding | undefined {
  const byPath = new Map(
    bindings.map((binding) => [scriptPathKey(binding.path), binding])
  );
  return (path) => byPath.get(scriptPathKey(path));
}

const SCRIPT_ORACLE_ROW_ID_INFIX = ':pending:';

/**
 * The rows of one oracle result: the calls of one site that share one input,
 * folded into a row with a count, in first-occurrence order. A row's id is
 * keyed by site so it keeps its identity while the text grows. `toolNameFor`
 * resolves a path through the run's bindings; a path the run cannot call
 * keeps the path, joined as connector and MCP tool names are.
 */
export function foldScriptOracleRows(
  result: Pick<ScriptOracleResult, 'calls'>,
  scriptToolUseId: string,
  toolNameFor: (path: readonly string[]) => string | undefined
): ScriptOracleRow[] {
  const rows = new Map<string, ScriptOracleRow>();
  const perSite = new Map<string, number>();
  for (const call of result.calls) {
    const siteKey = String(call.site ?? 'alias');
    const key = `${siteKey}|${call.path.join('.')}|${canonicalJsonStringify(call.input)}`;
    const existing = rows.get(key);
    if (existing) {
      existing.count++;
      continue;
    }
    const index = perSite.get(siteKey) ?? 0;
    perSite.set(siteKey, index + 1);
    rows.set(key, {
      id: `${scriptToolUseId}${SCRIPT_ORACLE_ROW_ID_INFIX}${siteKey}:${index}`,
      site: call.site,
      toolName: toolNameFor(call.path) ?? call.path.join('__'),
      path: [...call.path],
      input: call.input,
      count: 1,
    });
  }
  return [...rows.values()];
}

/** The rows every surface renders, within the wire cap, and the uncapped call count. */
function oracleState(
  result: ScriptOracleResult,
  bindings: readonly ReplToolBinding[],
  scriptToolUseId: string
): ScriptOracleState {
  const bindingAt = boundBinding(bindings);
  const rows = foldScriptOracleRows(
    result,
    scriptToolUseId,
    (path) => bindingAt(path)?.toolName
  );
  return {
    callCount: rows.reduce((total, row) => total + row.count, 0),
    rows: rows
      .slice(0, ORACLE_STATE_ROW_LIMIT)
      .map((row) => ({ ...row, input: capStrings(row.input) })),
  };
}

interface OracleEntry {
  scriptToolUseId: string;
  context: ScriptOracleContext;
  /** The longest text observed; a stream only grows it. */
  text: string;
  state?: ScriptOracleState;
  inFlight?: Promise<void>;
  /** A text that arrived mid-run or inside the interval; the latest wins. */
  pending?: string;
  timer?: ReturnType<typeof setTimeout>;
  lastStartedAt: number;
  /** Its stream ended: prefix runs no longer publish, and it stays only until its complete rows do. */
  settled?: true;
}

/** What a dry run's result depends on: its bindings and its text, as one comparable string. */
function memoKey(text: string, bindings: readonly ReplToolBinding[]): string {
  const key = bindings
    .map((binding) => `${binding.path.join('.')}=${binding.toolName}`)
    .sort()
    .join('\n');
  return `${key}\u0000${text}`;
}

/** Tool use ids are the provider's, so two sessions may stream the same one. */
function entryKey(sessionId: string, scriptToolUseId: string): string {
  return `${sessionId}\u0000${scriptToolUseId}`;
}

/**
 * One registry per process, keyed by session and Script tool use id: the
 * latest preview of every Script whose text is streaming, the run in
 * flight, and the text waiting for one. The TUI reads it in process; other
 * clients receive each change as a session notification. An entry lives as
 * long as the stream that observed it.
 */
export class ScriptOracle {
  private readonly entries = new Map<string, OracleEntry>();

  private readonly memo = new Map<
    string,
    Promise<ScriptOracleResult | undefined>
  >();

  private readonly changes = createChangeSignal('ScriptOracle');

  private version = 0;

  /**
   * Feed the text of a Script tool use as it streams. A text shorter than
   * one already observed is a partial update that does not carry the
   * program, so the longer one runs again instead.
   */
  observe(
    scriptToolUseId: string,
    text: string,
    context: ScriptOracleContext
  ): void {
    const key = entryKey(context.sessionId, scriptToolUseId);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        scriptToolUseId,
        context,
        text: '',
        state: { callCount: 0, rows: [] },
        lastStartedAt: 0,
      };
      this.entries.set(key, entry);
      this.changed(entry);
    }
    if (text.length >= entry.text.length) entry.text = text;
    // Previews need no worker for a program that has not read `tools` yet.
    if (!entry.text.includes('tools')) return;
    this.queue(key, entry, entry.text);
  }

  /**
   * The result for a complete call text, memoized by text and bindings, so
   * a retry of the same program costs no second run. A miss or a run the
   * deadline cut off (no worker in time, most often a cold start) is not
   * kept, or the program would get no rows, or too few, for as long as the
   * memo lived.
   */
  evaluate(
    text: string,
    bindings: readonly ReplToolBinding[],
    context: Pick<ScriptOracleContext, 'sessionId' | 'cwd'>
  ): Promise<ScriptOracleResult | undefined> {
    const key = memoKey(text, bindings);
    const kept = this.memo.get(key);
    if (kept) return kept;
    const promise = runScriptOracle({
      text,
      complete: true,
      bindings,
      sessionId: context.sessionId,
      cwd: context.cwd,
    });
    this.memo.set(key, promise);
    if (this.memo.size > ORACLE_MEMO_LIMIT) {
      this.memo.delete(this.memo.keys().next().value!);
    }
    void promise.then(
      (result) => {
        if (result === undefined || result.truncated) this.memo.delete(key);
      },
      () => this.memo.delete(key)
    );
    return promise;
  }

  /** The latest rows for a session's Script, as every surface renders them. */
  get(
    sessionId: string,
    scriptToolUseId: string
  ): ScriptOracleState | undefined {
    return this.entries.get(entryKey(sessionId, scriptToolUseId))?.state;
  }

  /** The session's Scripts with rows, for a client that joins mid-stream; undefined when none. */
  snapshot(sessionId: string): Record<string, ScriptOracleState> | undefined {
    const states: Record<string, ScriptOracleState> = {};
    let any = false;
    for (const entry of this.entries.values()) {
      if (entry.state && entry.context.sessionId === sessionId) {
        states[entry.scriptToolUseId] = entry.state;
        any = true;
      }
    }
    return any ? states : undefined;
  }

  /**
   * Let go of a session's Scripts once their streams have ended, publishing
   * each one's rows from its complete text first, so a surface reading the
   * registry sees them. A stream can end before its first prefix run
   * returns, and that run's result is dropped; the complete result is the
   * one the Script's approval evaluates, so publishing it costs no run of
   * its own.
   */
  settleSession(sessionId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.context.sessionId !== sessionId || entry.settled) continue;
      entry.settled = true;
      clearTimeout(entry.timer);
      const held = () => this.entries.get(key) === entry;
      const release = () => {
        if (!held()) return;
        this.entries.delete(key);
        this.changed();
      };
      if (!entry.text.includes('tools')) {
        release();
        continue;
      }
      void this.publish(
        entry,
        (bindings) => this.evaluate(entry.text, bindings, entry.context),
        held
      ).finally(release);
    }
  }

  /** Drop a session's Scripts, with any run they still wait for, publishing nothing. */
  releaseSession(sessionId: string): void {
    let released = false;
    for (const [key, entry] of this.entries) {
      if (entry.context.sessionId !== sessionId) continue;
      clearTimeout(entry.timer);
      this.entries.delete(key);
      released = true;
    }
    if (released) this.changed();
  }

  readonly subscribe = this.changes.subscribe;

  /** A counter that changes with every state change, for store snapshots. */
  getVersion(): number {
    return this.version;
  }

  /**
   * Run now, or once the run in flight ends and the interval since the last
   * start has passed; a text that arrives while one waits replaces it. The
   * stream only grows a Script's text, so runs that start in order finish
   * with ever longer texts. The timer re-queues rather than starts, so a
   * text it finds waiting behind a run that began meanwhile stays pending.
   */
  private queue(key: string, entry: OracleEntry, text: string): void {
    if (entry.inFlight) {
      entry.pending = text;
      return;
    }
    const wait = ORACLE_PREFIX_INTERVAL_MS - (Date.now() - entry.lastStartedAt);
    if (wait > 0) {
      entry.pending = text;
      entry.timer ??= setTimeout(() => {
        entry.timer = undefined;
        const next = entry.pending;
        entry.pending = undefined;
        if (next !== undefined) this.queue(key, entry, next);
      }, wait);
      return;
    }
    this.start(key, entry, text);
  }

  private start(key: string, entry: OracleEntry, text: string): void {
    // A run supersedes the text a timer was waiting to start, which is older.
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.pending = undefined;
    entry.lastStartedAt = Date.now();
    const { context } = entry;
    const live = () => this.entries.get(key) === entry && !entry.settled;
    entry.inFlight = this.publish(
      entry,
      (bindings) =>
        runScriptOracle({
          text,
          complete: false,
          bindings,
          sessionId: context.sessionId,
          cwd: context.cwd,
        }),
      live
    ).finally(() => {
      entry.inFlight = undefined;
      const next = entry.pending;
      entry.pending = undefined;
      if (next !== undefined && live()) {
        this.queue(key, entry, next);
      }
    });
  }

  /** Publish the rows of one dry run of an entry, if they changed and `current` still holds. */
  private async publish(
    entry: OracleEntry,
    run: (
      bindings: readonly ReplToolBinding[]
    ) => Promise<ScriptOracleResult | undefined>,
    current: () => boolean
  ): Promise<void> {
    try {
      const bindings = await entry.context.bindings();
      const result = await run(bindings);
      if (!result || !current()) return;
      const state = oracleState(result, bindings, entry.scriptToolUseId);
      // A longer text often yields the same rows, and every change
      // re-renders the TUI and notifies each client.
      if (isDeepStrictEqual(state, entry.state)) return;
      entry.state = state;
      this.changed(entry);
    } catch (error) {
      logWarn('[Script] Oracle run failed', { cause: error });
    }
  }

  private changed(entry?: OracleEntry): void {
    this.version++;
    this.changes.notify();
    if (entry?.state) {
      agentEventBus.emit(AgentEvent.ScriptOracleChanged, {
        sessionId: entry.context.sessionId,
        scriptToolUseId: entry.scriptToolUseId,
        oracle: entry.state,
      });
    }
  }
}

let oracle: ScriptOracle | undefined;

export function getScriptOracle(): ScriptOracle {
  oracle ??= new ScriptOracle();
  return oracle;
}

/**
 * The oracle's state for a session's Script: the registry's, live, while
 * this process hosts its stream; otherwise the rows the session state
 * received from the process that does.
 */
export function scriptOracleFor(
  sessionId: string | null | undefined,
  toolUse: { id: string; scriptOracle?: ScriptOracleState }
): ScriptOracleState | undefined {
  return (
    (sessionId ? getScriptOracle().get(sessionId, toolUse.id) : undefined) ??
    toolUse.scriptOracle
  );
}
