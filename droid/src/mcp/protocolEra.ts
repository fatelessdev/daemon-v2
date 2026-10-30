import { rmSync } from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';
import {
  isMissingFileError,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';

import {
  MCP_PROTOCOL_ERA_LEGACY_TTL_MS,
  MCP_PROTOCOL_ERA_RECORD_MAX_BYTES,
  MCP_PROTOCOL_ERA_STORE_DIRECTORY,
  MCP_PROTOCOL_ERA_STORE_VERSION,
  McpEraPlans,
} from '@/mcp/constants';
import { McpEraFileIgnoredReason, McpEraPlanSource } from '@/mcp/enums';
import { PersistedMcpLegacyVerdictSchema } from '@/mcp/schema';
import type { McpEraPlan } from '@/mcp/types';
import { readBoundedRegularFile } from '@/utils/boundedFileRead';

import type { ProtocolEra } from '@modelcontextprotocol/client';

// Keys come from mcpProtocolEraKey; anything else never names a file.
const MCP_PROTOCOL_ERA_KEY_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Remembers which servers turned out to speak only the 2025 protocol, so a
 * reconnect can skip the `server/discover` probe (and the sibling process a
 * stdio probe spawns). Modern verdicts are not stored: a modern server costs
 * the same one probe whether or not it is known, and probing keeps the
 * fallback to `initialize` available if it is downgraded.
 *
 * Each verdict is its own file, named by its key, so writers for different
 * servers never contend and two writers for one server race to an atomic
 * rename where either result is a valid verdict. There is no global entry
 * cap: disk use grows with the number of distinct servers ever recorded,
 * and an expired verdict is removed only when its own key is next planned.
 *
 * Every operation is best-effort and never throws; a lost or unreadable
 * file only costs one extra probe per server.
 */
export class McpProtocolEraStore {
  private readonly dir: string;

  // Each reason is reported once per store: `planFor` reads on every connect.
  private readonly reported = new Set<McpEraFileIgnoredReason>();

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, MCP_PROTOCOL_ERA_STORE_DIRECTORY);
  }

  async planFor(key: string): Promise<McpEraPlan> {
    const checkedAt = await this.read(key);
    if (checkedAt === undefined) {
      return McpEraPlans.probe;
    }
    const age = Date.now() - checkedAt;
    // A verdict from the future (clock moved back) is distrusted, not pinned,
    // and kept: it may be another process's fresh verdict on a skewed clock.
    if (age < 0) {
      return McpEraPlans.probe;
    }
    if (age < MCP_PROTOCOL_ERA_LEGACY_TTL_MS) {
      return McpEraPlans.cachedLegacy;
    }
    this.remove(key);
    return McpEraPlans.probe;
  }

  /**
   * Learns from a connection that succeeded under `plan`. Only a probe's
   * verdict is evidence: a cached verdict must age out rather than refresh
   * itself forever. Callers skip inconclusive probes (see
   * `connectWithProtocolEra`). A modern connection under any plan drops a
   * legacy verdict. A cancelled connect records nothing.
   */
  async recordConnected(
    key: string,
    plan: McpEraPlan,
    era: ProtocolEra | undefined,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<void> {
    if (era !== 'modern' && plan.source !== McpEraPlanSource.Probe) {
      return;
    }
    if (era !== 'legacy') {
      await this.forget(key, { signal });
      return;
    }
    const filePath = this.pathFor(key);
    if (!filePath || signal?.aborted) {
      return;
    }
    // A failed save is logged by the json store and costs one probe.
    saveJsonFileAtomic(
      filePath,
      `${filePath}.bak`,
      PersistedMcpLegacyVerdictSchema.parse({
        version: MCP_PROTOCOL_ERA_STORE_VERSION,
        checkedAt: Date.now(),
      }),
      {
        maxExistingBytes: MCP_PROTOCOL_ERA_RECORD_MAX_BYTES,
        maxBytes: MCP_PROTOCOL_ERA_RECORD_MAX_BYTES,
      }
    );
  }

  /** Drops `key`'s verdict, unless the connect was cancelled. */
  async forget(
    key: string,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<void> {
    if (signal?.aborted) {
      return;
    }
    this.remove(key);
  }

  /**
   * Synchronous, like the save, so a removal can never land after, and
   * delete, a later verdict for the same key from this process.
   */
  private remove(key: string): void {
    const filePath = this.pathFor(key);
    if (!filePath) {
      return;
    }
    for (const target of [filePath, `${filePath}.bak`]) {
      try {
        rmSync(target, { force: true });
      } catch (error) {
        logWarn('[McpProtocolEraStore] Failed to remove a protocol era file', {
          cause: error,
        });
      }
    }
  }

  private pathFor(key: string): string | undefined {
    return MCP_PROTOCOL_ERA_KEY_PATTERN.test(key)
      ? path.join(this.dir, `${key}.json`)
      : undefined;
  }

  private ignored(reason: McpEraFileIgnoredReason): void {
    if (this.reported.has(reason)) return;
    this.reported.add(reason);
    logWarn('[McpProtocolEraStore] Ignoring protocol era file contents', {
      reason,
    });
  }

  /** The epoch ms `key`'s legacy verdict was observed, if one is readable. */
  private async read(key: string): Promise<number | undefined> {
    const filePath = this.pathFor(key);
    if (!filePath) {
      return undefined;
    }
    let content: string | undefined;
    try {
      ({ content } = await readBoundedRegularFile(
        filePath,
        MCP_PROTOCOL_ERA_RECORD_MAX_BYTES
      ));
    } catch (error) {
      if (!isMissingFileError(error, filePath)) {
        logWarn('[McpProtocolEraStore] Ignoring unreadable protocol era file', {
          cause: error,
        });
      }
      return undefined;
    }
    if (content === undefined) {
      this.ignored(McpEraFileIgnoredReason.NotRegularOrTooLarge);
      return undefined;
    }
    let json: unknown;
    try {
      json = JSON.parse(content);
    } catch {
      // The parse error quotes file contents, so only its category is logged.
      this.ignored(McpEraFileIgnoredReason.Unparseable);
      return undefined;
    }
    const parsed = PersistedMcpLegacyVerdictSchema.safeParse(json);
    if (!parsed.success) {
      this.ignored(McpEraFileIgnoredReason.UnrecognizedShape);
      return undefined;
    }
    return parsed.data.checkedAt;
  }
}
