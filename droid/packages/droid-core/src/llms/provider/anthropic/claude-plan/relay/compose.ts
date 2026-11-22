import { billingBlockFor, firstUserText } from './fingerprint';

import type { BillingBlockResult } from './fingerprint';

/**
 * Merges Droid's request with the one Claude Code made for the same turn
 * (docs/claude-plan-relay.md, "Design"). Droid writes the whole body; Claude
 * Code supplies only its two leading system blocks (billing line, identity
 * line) without their cache marks, its `metadata`, and its betas. So Droid's
 * prompt, tools, signed thinking and cache marks reach the model untouched,
 * and Claude Code's own messages (its date and account reminders) never do.
 */

type Json = Record<string, unknown>;
type TextBlock = { type: 'text'; text: string; [key: string]: unknown };

const BILLING_PREFIX = 'x-anthropic-billing-header:';

export function splitBetas(value: string | string[] | undefined): string[] {
  const joined = Array.isArray(value) ? value.join(',') : (value ?? '');
  return joined
    .split(',')
    .map((beta) => beta.trim())
    .filter(Boolean);
}

/** Claude Code's set plus Droid's, in that order, without duplicates. */
export function unionBetas(cc: readonly string[], droid: readonly string[]): string[] {
  return [...new Set([...cc, ...droid])];
}

function droidSystemBlocks(system: unknown): unknown[] {
  if (typeof system === 'string') {
    return system ? [{ type: 'text', text: system }] : [];
  }
  return Array.isArray(system) ? system : [];
}

function withoutCacheMark(block: unknown): unknown {
  if (!block || typeof block !== 'object') return block;
  const { cache_control: _dropped, ...rest } = block as Json;
  return rest;
}

export type ComposeResult =
  | {
      ok: true;
      body: Json;
      betas: string[];
      billing: BillingBlockResult['status'];
    }
  /** Claude Code's request no longer starts with its billing block: sending it would not be billed to the plan. */
  | { ok: false; reason: string };

export function compose({
  droidBody,
  ccBody,
  droidBetas,
  ccBetas,
  fedText,
}: {
  droidBody: Json;
  ccBody: Json;
  droidBetas: readonly string[];
  ccBetas: readonly string[];
  /** The text the relay gave Claude Code as its user message. */
  fedText: string;
}): ComposeResult {
  const ccSystem = Array.isArray(ccBody.system) ? ccBody.system : [];
  const [billing, identity] = ccSystem as unknown[];
  const billingText =
    billing && typeof billing === 'object' ? (billing as TextBlock).text : undefined;
  if (typeof billingText !== 'string' || !billingText.startsWith(BILLING_PREFIX)) {
    return {
      ok: false,
      reason: "Claude Code's request no longer starts with its billing block",
    };
  }
  if (!identity || typeof identity !== 'object') {
    return { ok: false, reason: "Claude Code's request has no identity block" };
  }

  // Claude Code hashed the message it was given; the code must match the
  // messages actually sent. Either text verifies the algorithm.
  const sentText = firstUserText(droidBody.messages);
  let block = billingBlockFor({ ccBlockText: billingText, fedText, sentText });
  if (block.status === 'unverified') {
    const ccText = firstUserText(ccBody.messages);
    if (ccText !== fedText) {
      block = billingBlockFor({ ccBlockText: billingText, fedText: ccText, sentText });
    }
  }

  const lead = [
    { ...(withoutCacheMark(billing) as Json), text: block.text },
    withoutCacheMark(identity),
  ];
  const { metadata: _droidMetadata, system: _droidSystem, ...droidRest } = droidBody;
  const body: Json = {
    ...droidRest,
    system: [...lead, ...droidSystemBlocks(droidBody.system)],
  };
  if (ccBody.metadata !== undefined) body.metadata = ccBody.metadata;
  return {
    ok: true,
    body,
    betas: unionBetas(ccBetas, droidBetas),
    billing: block.status,
  };
}
