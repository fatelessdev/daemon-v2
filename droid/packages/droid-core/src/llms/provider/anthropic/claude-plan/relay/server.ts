import { randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

import { logInfo, logWarn } from '@factory/logging';

import { compose, splitBetas } from './compose';
import { firstUserText } from './fingerprint';
import {
  OverageGuard,
  readPlanLimit,
  USAGE_CREDITS_REFUSAL,
} from './ratelimit';
import {
  sendRelayError,
  sendSyntheticReply,
  sendTurnConsumed,
} from './replies';
import { WorkerPool } from './workers';
import { ClaudePlanErrorCode } from '../enums';

import type { Worker } from './workers';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The loopback relay (docs/claude-plan-relay.md, "Design"). Droid posts its
 * whole request to `/d/v1/messages` with the relay's secret as its key. A
 * started `claude` gets that request's first user text and posts its own
 * request to `/t/<turn>/v1/messages`. The relay sends Droid's body, with
 * Claude Code's billing and identity blocks, metadata and login headers, to
 * Anthropic exactly once, streams the reply to Droid, and gives Claude Code a
 * made-up `end_turn`.
 *
 * Privacy: Claude Code's headers, metadata and messages are forwarded, never
 * read beyond the header names, the betas and the first two system blocks,
 * and never logged.
 */

const UPSTREAM_HOST = 'api.anthropic.com';
/**
 * Tests only: a port on 127.0.0.1 that stands in for Anthropic over plain
 * HTTP, so refusals that cost plan use to provoke (the usage limit) can be
 * checked. Only a port is taken, so the login can never leave the machine.
 */
function testUpstreamPort(): number | undefined {
  const port = Number(process.env.DAEMON_CLAUDE_PLAN_TEST_UPSTREAM_PORT);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined;
}
/** How long `claude` may take to make its request after it got its message. */
const REQUEST_DEADLINE_MS = 60_000;
/** How long `claude` may take to exit after its made-up reply. */
const EXIT_DEADLINE_MS = 15_000;
/** Ends an upstream request that sends nothing for this long. */
const UPSTREAM_IDLE_MS = 10 * 60 * 1000;

const STRIP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'proxy-authorization',
  'proxy-connection',
  'keep-alive',
]);
const STRIP_RESPONSE_HEADERS = new Set([
  'connection',
  'transfer-encoding',
  'server',
  'date',
  'content-length',
  'content-encoding',
  'keep-alive',
]);

type Headers = Record<string, string | string[] | undefined>;

interface Turn {
  worker: Worker;
  model: string;
  droidBody: Record<string, unknown>;
  droidBetas: string[];
  fedText: string;
  droidRes: ServerResponse;
  /** Claude Code made its one request. */
  used: boolean;
  /** Droid's reply was finished or abandoned. */
  done: boolean;
  upstream?: http.ClientRequest;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(raw: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function sameSecret(given: string | undefined, secret: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function formatReset(at: number | undefined): string {
  return at ? new Date(at).toLocaleString() : 'the plan limit resets';
}

/** The last line `claude` printed, without anything that looks like an address. */
function lastLine(output: string): string {
  const line =
    output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? '';
  return line.replace(/[^\s@]+@[^\s@]+/g, '<redacted>').slice(0, 300);
}

export class ClaudePlanRelay {
  readonly secret = randomBytes(24).toString('base64url');

  private readonly server: http.Server;

  private readonly turns = new Map<string, Turn>();

  private readonly guard = new OverageGuard();

  private pool: WorkerPool | undefined;

  private port = 0;

  constructor(private readonly locate: () => string | undefined) {
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((error: unknown) => {
        logWarn('[claude-plan] relay handler failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent) {
          sendRelayError(
            res,
            502,
            ClaudePlanErrorCode.CliFailed,
            'The Claude plan relay failed.'
          );
        } else {
          res.destroy();
        }
      });
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/d`;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    this.server.unref();
    logInfo('[claude-plan] relay listening', { port: this.port });
  }

  /** Starts a `claude` for this model ahead of its first turn. */
  warm(model: string): void {
    this.workers()?.prestart(model);
  }

  close(): void {
    this.pool?.dispose();
    this.server.close();
  }

  private workers(): WorkerPool | undefined {
    if (this.pool) return this.pool;
    const executable = this.locate();
    if (!executable) return undefined;
    this.pool = new WorkerPool(
      executable,
      (turnId) => `http://127.0.0.1:${this.port}/t/${turnId}`
    );
    return this.pool;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'POST' && path === '/d/v1/messages') {
      return this.handleDroid(req, res);
    }
    const turn = /^\/t\/([0-9a-f]{32})\/v1\/messages$/.exec(path);
    if (req.method === 'POST' && turn) {
      return this.handleClaude(turn[1]!, req, res);
    }
    await readBody(req).catch(() => undefined);
    if (path.startsWith('/t/')) {
      // Any other call from Claude Code never reaches Anthropic.
      sendTurnConsumed(res);
      return;
    }
    res.writeHead(404).end();
  }

  private async handleDroid(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const bearer = single(req.headers.authorization)?.replace(/^Bearer\s+/i, '');
    if (
      !sameSecret(single(req.headers['x-api-key']), this.secret) &&
      !sameSecret(bearer, this.secret)
    ) {
      await readBody(req).catch(() => undefined);
      res.writeHead(401).end();
      return;
    }
    const raw = await readBody(req);
    const blockedUntil = this.guard.refusesUntil();
    if (blockedUntil !== undefined) {
      sendRelayError(
        res,
        403,
        ClaudePlanErrorCode.UsageCredits,
        `A Claude plan reply was paid from usage credits, so Claude plan turns are stopped until ${formatReset(blockedUntil)}.`
      );
      return;
    }
    const droidBody = parseJson(raw);
    if (!droidBody || typeof droidBody.model !== 'string') {
      res
        .writeHead(400, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Request body is not a Messages request.' },
          })
        );
      return;
    }
    const pool = this.workers();
    if (!pool) {
      sendRelayError(
        res,
        503,
        ClaudePlanErrorCode.CliMissing,
        'Claude Code (`claude`) is not installed or not on PATH.'
      );
      return;
    }

    const model = droidBody.model;
    const worker = pool.take(model);
    const turn: Turn = {
      worker,
      model,
      droidBody,
      droidBetas: splitBetas(req.headers['anthropic-beta']),
      fedText: firstUserText(droidBody.messages) || '.',
      droidRes: res,
      used: false,
      done: false,
    };
    this.turns.set(worker.turnId, turn);
    worker.feed(turn.fedText);

    const deadline = setTimeout(() => {
      if (turn.used || turn.done) return;
      worker.kill();
      this.fail(
        turn,
        502,
        ClaudePlanErrorCode.CliFailed,
        `Claude Code did not make its request within ${REQUEST_DEADLINE_MS / 1000} s.`
      );
    }, REQUEST_DEADLINE_MS);

    void worker.exited.then((exit) => {
      clearTimeout(deadline);
      if (!turn.used && !turn.done) {
        const output = worker.output();
        const signedOut =
          /\/login|not logged in|log in|invalid api key|oauth token|authentication/i.test(
            output
          );
        this.fail(
          turn,
          signedOut ? 401 : 502,
          signedOut ? ClaudePlanErrorCode.NotSignedIn : ClaudePlanErrorCode.CliFailed,
          exit.error
            ? `Claude Code could not start: ${exit.error}.`
            : `Claude Code exited (code ${exit.code}) before its request: ${lastLine(output)}`
        );
      }
      // Late requests for this turn get the local refusal.
      setTimeout(() => this.turns.delete(worker.turnId), 60_000).unref?.();
    });

    res.on('close', () => {
      if (turn.done) return;
      // Droid went away (the user stopped the turn): nothing more upstream.
      turn.done = true;
      turn.upstream?.destroy();
      worker.kill();
    });
  }

  private fail(
    turn: Turn,
    status: number,
    code: ClaudePlanErrorCode,
    message: string
  ): void {
    if (turn.done) return;
    turn.done = true;
    logWarn('[claude-plan] turn refused', { code, message });
    sendRelayError(turn.droidRes, status, code, message);
  }

  private async handleClaude(
    turnId: string,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const turn = this.turns.get(turnId);
    if (!turn || turn.used || turn.done) {
      await readBody(req).catch(() => undefined);
      sendTurnConsumed(res);
      return;
    }
    turn.used = true;
    const raw = await readBody(req);
    const ccStream = (parseJson(raw)?.stream ?? false) === true;
    const endClaude = (upstreamHeaders: Headers = {}) => {
      sendSyntheticReply(res, { upstreamHeaders, stream: ccStream, model: turn.model });
      const exitDeadline = setTimeout(() => turn.worker.kill(), EXIT_DEADLINE_MS);
      exitDeadline.unref?.();
      void turn.worker.exited.then(() => clearTimeout(exitDeadline));
    };
    if (turn.done) {
      endClaude();
      return;
    }

    // Only a plan login (an OAuth bearer token) is billed to the plan. An API
    // key would be billed to the API account instead.
    const hasBearer = /^Bearer\s/i.test(single(req.headers.authorization) ?? '');
    if (!hasBearer || req.headers['x-api-key'] !== undefined) {
      endClaude();
      this.fail(
        turn,
        401,
        ClaudePlanErrorCode.NotSignedIn,
        'Claude Code is signed in with an API key, not a Claude plan.'
      );
      return;
    }

    const ccBody = parseJson(raw) ?? {};
    const composed = compose({
      droidBody: turn.droidBody,
      ccBody,
      droidBetas: turn.droidBetas,
      ccBetas: splitBetas(req.headers['anthropic-beta']),
      fedText: turn.fedText,
    });
    if (!composed.ok) {
      endClaude();
      this.fail(
        turn,
        502,
        ClaudePlanErrorCode.CliFailed,
        `${composed.reason}; this Claude Code version is not supported yet.`
      );
      return;
    }
    if (composed.billing === 'unverified' || composed.billing === 'unrecognized') {
      logWarn('[claude-plan] billing code kept as Claude Code wrote it', {
        billing: composed.billing,
      });
    }

    const payload = Buffer.from(JSON.stringify(composed.body));
    const headers: Record<string, string | string[] | number> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined && !STRIP_REQUEST_HEADERS.has(key)) {
        headers[key] = value;
      }
    }
    headers['anthropic-beta'] = composed.betas.join(',');
    headers['accept-encoding'] = 'identity';
    headers['content-length'] = payload.length;

    const search = new URL(req.url ?? '/', 'http://127.0.0.1').search;
    const testPort = testUpstreamPort();
    const upstream =
      testPort === undefined
        ? https.request({
            hostname: UPSTREAM_HOST,
            method: 'POST',
            path: `/v1/messages${search}`,
            headers,
          })
        : http.request({
            hostname: '127.0.0.1',
            port: testPort,
            method: 'POST',
            path: `/v1/messages${search}`,
            headers,
          });
    turn.upstream = upstream;
    upstream.setTimeout(UPSTREAM_IDLE_MS, () =>
      upstream.destroy(new Error('Anthropic sent nothing for 10 minutes'))
    );
    upstream.on('error', (error) => {
      endClaude();
      if (turn.done) return;
      turn.done = true;
      const droidRes = turn.droidRes;
      if (droidRes.headersSent) {
        droidRes.destroy(error);
        return;
      }
      droidRes
        .writeHead(502, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: `Could not reach Anthropic: ${error.message}` },
          })
        );
    });
    upstream.on('response', (up) => {
      // Usage numbers only: never a header, a body or the login.
      const limit = readPlanLimit(up.headers);
      logInfo('[claude-plan] turn sent', {
        model: turn.model,
        status: up.statusCode,
        billing: composed.billing,
        fiveHourUtilization: limit?.fiveHourUtilization,
        weeklyUtilization: limit?.weeklyUtilization,
      });
      void this.relayResponse(turn, up, endClaude);
    });
    upstream.end(payload);
  }

  private async relayResponse(
    turn: Turn,
    up: IncomingMessage,
    endClaude: (headers: Headers) => void
  ): Promise<void> {
    const status = up.statusCode ?? 502;
    const limit = readPlanLimit(up.headers);
    this.guard.record(limit);
    endClaude(up.headers);
    if (limit?.usedCredits) {
      logWarn('[claude-plan] this reply was paid from usage credits', {
        resetsAt: limit.resetsAt,
      });
    }
    if (turn.done) {
      up.resume();
      return;
    }
    const droidRes = turn.droidRes;
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(up.headers)) {
      if (value !== undefined && !STRIP_RESPONSE_HEADERS.has(key)) {
        out[key] = value;
      }
    }

    if (status >= 400) {
      const text = (await readBody(up).catch(() => Buffer.alloc(0))).toString('utf8');
      if (turn.done) return;
      if (status === 429 && limit?.status === 'rejected') {
        this.fail(
          turn,
          429,
          ClaudePlanErrorCode.UsageLimit,
          `This Claude plan's usage limit is reached until ${formatReset(limit.resetsAt)}.`
        );
        return;
      }
      if (USAGE_CREDITS_REFUSAL.test(text)) {
        this.fail(
          turn,
          403,
          ClaudePlanErrorCode.UsageCredits,
          'Anthropic would bill this request to usage credits, not the Claude plan.'
        );
        return;
      }
      turn.done = true;
      droidRes.writeHead(status, out).end(text);
      return;
    }

    droidRes.writeHead(status, out);
    up.on('data', (chunk: Buffer) => droidRes.write(chunk));
    up.on('end', () => {
      turn.done = true;
      droidRes.end();
    });
    up.on('error', (error) => {
      if (turn.done) return;
      turn.done = true;
      droidRes.destroy(error);
    });
  }
}
