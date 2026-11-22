/**
 * Run after every Claude Code update (docs/claude-plan-relay.md, step 7):
 * does the installed `claude` still make the request the Claude-plan relay is
 * built on?
 *
 *   bun scripts/check-claude-plan.ts            # checks, plus one tiny live request
 *   bun scripts/check-claude-plan.ts --offline  # no plan usage at all
 *   bun scripts/check-claude-plan.ts --accept   # after reading a FAIL: take this
 *                                               # version's shape as the baseline
 *
 * Offline: `claude` is started exactly as the relay starts it (the relay's own
 * `Worker`), pointed at a local capture server that answers with the relay's
 * made-up reply, so nothing reaches Anthropic. Checked against
 * `check-claude-plan.baseline.json`:
 * - one request, `POST /v1/messages?beta=true`, on the plan login (a bearer
 *   token, no API key; header names only, values never read);
 * - `system[0]` is the billing block, its fields unchanged, and the relay's
 *   billing code reproduces Claude Code's (`fingerprint.ts`);
 * - the identity block and the count of system blocks are unchanged;
 * - the betas are unchanged (a new one may be required);
 * - the relay's `compose` takes the request, billing `match`;
 * - `claude` exits 0 after the made-up reply.
 * Usage limit, also offline: the real relay is pointed at a local stand-in for
 * Anthropic (`DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT`) that answers 429 with the
 * plan-limit headers; Droid must get `claude_plan_usage_limit` with the reset
 * time, and the turn must reach Anthropic once (no retry).
 * Live (one Haiku request through the real relay, a few tokens): Anthropic
 * answers 200, billing `match`, and the unified rate-limit headers are sent.
 *
 * Prints usage numbers only; never a header value other than the betas, a
 * token, `metadata` or the account.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

import { setLogToConsole } from '../droid/packages/logging/src';
import { locateClaude } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/cli';
import { compose, splitBetas } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/compose';
import { billingBlockFor } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/fingerprint';
import { getClaudePlanRelay } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/index';
import { ClaudePlanRelay } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/server';
import { readPlanLimit } from'../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/ratelimit';
import { sendSyntheticReply, sendTurnConsumed } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/replies';
import { Worker } from '../droid/packages/droid-core/src/llms/provider/anthropic/claude-plan/relay/workers';

const MODEL = 'claude-haiku-5-5';
const FED = "Check the relay's request shape, please.";
const BASELINE = join(import.meta.dir, 'check-claude-plan.baseline.json');
const offline = process.argv.includes('--offline');
const accept = process.argv.includes('--accept');

interface Shape {
  claudeVersion: string;
  request: string;
  systemBlocks: number;
  /** `system[0]` with its version and code taken out. */
  billingFields: string;
  identity: string;
  betas: string[];
}

let failed = 0;
function check(name: string, ok: boolean, saw?: unknown) {
  if (!ok) failed += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && saw !== undefined ? `\n        saw: ${typeof saw === 'string' ? saw : JSON.stringify(saw)}` : ''}`);
}

type Captured = { method: string; path: string; headerNames: string[]; betas: string[]; bearer: boolean; apiKey: boolean; body: Record<string, any> };

/** Claude Code's request for one turn, as the relay would receive it. */
async function capture(executable: string): Promise<{ requests: Captured[]; exit: number | null; output: string }> {
  const requests: Captured[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, any> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {}
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      requests.push({
        method: req.method ?? '',
        // The turn id is random: only what follows it.
        path: url.pathname.replace(/^\/t\/[0-9a-f]{32}/, '') + url.search,
        headerNames: Object.keys(req.headers).sort(),
        betas: splitBetas(req.headers['anthropic-beta']),
        bearer: /^Bearer\s/i.test(String(req.headers.authorization ?? '')),
        apiKey: req.headers['x-api-key'] !== undefined,
        body,
      });
      if (requests.length === 1 && req.method === 'POST' && url.pathname.endsWith('/v1/messages')) {
        sendSyntheticReply(res, { upstreamHeaders: {}, stream: body.stream === true, model: MODEL });
      } else {
        sendTurnConsumed(res);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const worker = new Worker(MODEL, executable, (turn) => `http://127.0.0.1:${port}/t/${turn}`);
  worker.feed(FED);
  const exit = await Promise.race([
    worker.exited,
    new Promise<{ code: null; error: string }>((resolve) => setTimeout(() => resolve({ code: null, error: 'no exit in 60 s' }), 60_000)),
  ]);
  if (exit.code === null) worker.kill();
  server.close();
  // Claude Code's output can name the account: only a failure shows its last line, emails removed.
  const output = (worker.output().split(/\r?\n/).filter(Boolean).at(-1) ?? '').replace(/[^\s@]+@[^\s@]+/g, '<redacted>');
  return { requests, exit: exit.code, output: exit.error ?? output };
}

/**
 * The plan's usage limit, without spending plan use: the real relay and the
 * real `claude`, with a local stand-in for Anthropic
 * (`DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT`) that refuses as the plan does at
 * its limit. Droid must get `claude_plan_usage_limit` (which Droid's
 * Claude-plan provider treats as a refusal, not retried) with the reset time,
 * from one upstream request. The stand-in reads nothing it is sent.
 */
async function usageLimit(executable: string): Promise<void> {
  let upstreamRequests = 0;
  const resetSeconds = Math.floor(Date.now() / 1000) + 3 * 3600;
  const anthropic = http.createServer((req, res) => {
    upstreamRequests += 1;
    req.resume();
    req.on('end', () => {
      res
        .writeHead(429, {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-utilization': '1.0',
          'anthropic-ratelimit-unified-5h-reset': String(resetSeconds),
          'anthropic-ratelimit-unified-7d-status': 'allowed',
          'anthropic-ratelimit-unified-7d-utilization': '0.5',
          'anthropic-ratelimit-unified-overage-status': 'rejected',
        })
        .end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited.' } }));
    });
  });
  await new Promise<void>((resolve) => anthropic.listen(0, '127.0.0.1', resolve));
  process.env.DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT = String((anthropic.address() as { port: number }).port);
  const relay = new ClaudePlanRelay(() => executable);
  await relay.listen();
  try {
    const res = await fetch(`${relay.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': relay.secret, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
    });
    const body: any = await res.json().catch(() => ({}));
    check(
      "usage limit: Droid gets the plan's usage-limit refusal",
      res.status === 429 && body.code === 'claude_plan_usage_limit' && body.error?.type === 'rate_limit_error',
      { status: res.status, code: body.code, type: body.error?.type }
    );
    const shown = new Date(resetSeconds * 1000);
    check(
      'usage limit: the message says when the limit lifts',
      typeof body.error?.message === 'string' && body.error.message.includes(shown.toLocaleString()),
      { message: body.error?.message, reset: shown.toISOString() }
    );
    check('usage limit: one request reached Anthropic', upstreamRequests === 1, upstreamRequests);
  } finally {
    relay.close();
    anthropic.close();
    delete process.env.DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT;
  }
}

/** The live request through the real relay: status, billing, the rate-limit headers. */
async function live(): Promise<void> {
  const sent: Record<string, unknown>[] = [];
  setLogToConsole((_level, message, metadata) => {
    if (message === '[claude-plan] turn sent' && metadata) sent.push(metadata as Record<string, unknown>);
  });
  const relay = await getClaudePlanRelay();
  try {
    const res = await fetch(`${relay.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': relay.secret, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] }),
    });
    const text = await res.text();
    const headers = Object.fromEntries(res.headers.entries());
    const limit = readPlanLimit(headers);
    check('live: Anthropic answers 200', res.status === 200, `${res.status} ${text.slice(0, 300)}`);
    check('live: the billing code matched', sent.at(-1)?.billing === 'match', sent.at(-1));
    check(
      'live: the unified rate-limit headers are sent',
      limit !== undefined && limit.fiveHourUtilization !== undefined && limit.weeklyUtilization !== undefined,
      Object.keys(headers).filter((h) => h.startsWith('anthropic-ratelimit-'))
    );
    if (limit) console.log(`  plan use: 5h ${limit.fiveHourUtilization}, week ${limit.weeklyUtilization}, status ${limit.status}`);
  } finally {
    relay.close();
  }
}

async function main(): Promise<number> {
  const executable = locateClaude();
  if (!executable) {
    console.log('  FAIL  `claude` is not installed or not on PATH');
    return 1;
  }
  const version = (Bun.spawnSync([executable, '--version']).stdout.toString().match(/\d+\.\d+\.\d+/) ?? ['?'])[0];
  console.log(`== claude ${version} (${executable})`);

  const { requests, exit, output } = await capture(executable);
  const first = requests[0];
  const system: { text?: string }[] = Array.isArray(first?.body.system) ? first.body.system : [];
  const billing = system[0]?.text ?? '';
  const now: Shape = {
    claudeVersion: version,
    request: first ? `${first.method} ${first.path}` : '(none)',
    systemBlocks: system.length,
    billingFields: billing.replace(/cc_version=\d+\.\d+\.\d+\.[0-9a-f]{3}/, 'cc_version=<version>.<code>'),
    identity: system[1]?.text ?? '',
    betas: [...(first?.betas ?? [])].sort(),
  };

  if (accept) {
    writeFileSync(BASELINE, `${JSON.stringify(now, null, 2)}\n`);
    console.log(`  baseline written: ${BASELINE}`);
  }
  if (!existsSync(BASELINE)) {
    console.log(`  FAIL  no baseline: read this output, then run with --accept\n${JSON.stringify(now, null, 2)}`);
    return 1;
  }
  const base: Shape = JSON.parse(readFileSync(BASELINE, 'utf8'));
  console.log(`  baseline from claude ${base.claudeVersion}`);

  check('one request per turn, nothing else', requests.length === 1, requests.map((r) => `${r.method} ${r.path}`));
  check('the request is the one the relay takes', now.request === base.request, now.request);
  check('signed in with a plan login (a bearer token, no API key)', !!first?.bearer && !first.apiKey, first && { bearer: first.bearer, apiKey: first.apiKey });
  check('system[0] is the billing block', billing.startsWith('x-anthropic-billing-header:'), billing.slice(0, 80));
  check("the billing block's fields are unchanged", now.billingFields === base.billingFields, now.billingFields);
  const code = billingBlockFor({ ccBlockText: billing, fedText: FED, sentText: FED });
  check("the relay's billing code reproduces Claude Code's", code.status === 'match', code.status);
  check('the identity block is unchanged', now.identity === base.identity, now.identity.slice(0, 200));
  check("the count of Claude Code's system blocks is unchanged", now.systemBlocks === base.systemBlocks, now.systemBlocks);
  const added = now.betas.filter((b) => !base.betas.includes(b));
  const dropped = base.betas.filter((b) => !now.betas.includes(b));
  check('the betas are unchanged', added.length === 0 && dropped.length === 0, { added, dropped });
  if (first) {
    const composed = compose({
      droidBody: { model: MODEL, max_tokens: 16, system: [{ type: 'text', text: 'Droid.' }], messages: [{ role: 'user', content: [{ type: 'text', text: FED }] }] },
      ccBody: first.body,
      droidBetas: [],
      ccBetas: first.betas,
      fedText: FED,
    });
    check("the relay's compose takes the request", composed.ok && composed.billing === 'match', composed.ok ? composed.billing : composed.reason);
  }
  check('claude exits 0 after the made-up reply', exit === 0, { exit, output });
  await usageLimit(executable);

  if (offline) console.log('  live request skipped (--offline)');
  else if (failed === 0) await live();
  else console.log('  live request skipped: fix the offline failures first');

  console.log(failed === 0 ? '\nall checks passed' : `\n${failed} check(s) failed`);
  return failed === 0 ? 0 : 1;
}

process.exit(await main());
