import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test } from 'bun:test';

import { MissionV2SessionKind } from '@factory/common/session';

import { partitionDeferredTools } from '@/agent/deferredTools';
import {
  AIRGAP_BASE_TOOL_IDS,
  HACKBOT_NATIVE_TOOL_IDS,
  resolveAirgapRestrictToolIds,
} from '@/sandbox/hackbotAirgapPolicy';
import { HACKBOT_NATIVE_TOOLS } from '@/tools/hackbot/definitions';
import {
  buildGatewayPayload,
  callHackbotGateway,
} from '@/tools/hackbot/client';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-native-tools-'));
afterAll(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('Hackbot v8 native hb_* Droid tools', () => {
  test('2 core + 4 self-describing deferred tools fit Turn-1 token budget with zero nested root unions', () => {
    expect(HACKBOT_NATIVE_TOOLS).toHaveLength(6);
    expect(HACKBOT_NATIVE_TOOLS.map((t) => t.id)).toEqual([
      ...HACKBOT_NATIVE_TOOL_IDS,
    ]);
    const core = HACKBOT_NATIVE_TOOLS.filter((t) => !t.deferred);
    const deferred = HACKBOT_NATIVE_TOOLS.filter((t) => t.deferred);
    expect(core.map((t) => t.llmId)).toEqual(['hb_state', 'hb_finding']);
    expect(deferred.map((t) => t.llmId)).toEqual([
      'hb_sweep_authz_fk_workflow',
      'hb_race_burst',
      'hb_oob_canary',
      'hb_js_decompile',
    ]);

    let turn1Chars = 0;
    for (const tool of core) {
      const schema = tool.inputSchema as unknown as Record<string, unknown>;
      expect(schema.oneOf).toBeUndefined();
      expect(schema.anyOf).toBeUndefined();
      turn1Chars += JSON.stringify({
        name: tool.llmId,
        description: tool.description,
        input_schema: schema,
      }).length;
    }
    for (const tool of deferred) {
      const words = (tool.llmId ?? '').split('_').filter((w) => w !== 'hb');
      expect(words.length).toBeGreaterThanOrEqual(2);
      turn1Chars += (tool.llmId ?? '').length + 4;
    }
    // Budget from docs/specs/templates/tool-schemas.md: strictly <= 1,000 tokens (<= 4,000 chars)
    expect(turn1Chars).toBeLessThanOrEqual(4000);
    const stateProps = (core[0]!.inputSchema as unknown as { properties?: Record<string, { enum?: string[] }> }).properties;
    expect(stateProps?.collection?.enum).toEqual([
      'routes',
      'graphql_ops',
      'feature_flags',
      'sinks',
      'flows',
      'objects',
      'unknowns',
      'hypotheses',
    ]);
  });

  test('deferred partition hides Tier-2 tools behind ToolSearch until loaded', () => {
    const descriptors = HACKBOT_NATIVE_TOOLS.map((tool) => ({
      spec: {
        name: tool.llmId ?? tool.id,
        description: tool.description,
        input_schema: tool.inputSchema,
      },
      ...(tool.deferred ? { deferred: true } : {}),
    }));
    const initial = partitionDeferredTools(descriptors, new Set());
    expect(initial.exposed.map((s) => s.name)).toEqual([
      'hb_state',
      'hb_finding',
    ]);
    expect(initial.hidden.map((h) => h.spec.name)).toEqual([
      'hb_sweep_authz_fk_workflow',
      'hb_race_burst',
      'hb_oob_canary',
      'hb_js_decompile',
    ]);
  });

  test('airgap ceiling allows tool-search-cli, structured-output-cli, and requested hb_* while blocking retired or unrequested tools', () => {
    expect(AIRGAP_BASE_TOOL_IDS).toContain('tool-search-cli');
    expect(AIRGAP_BASE_TOOL_IDS).toContain('structured-output-cli');
    for (const id of HACKBOT_NATIVE_TOOL_IDS) {
      expect(AIRGAP_BASE_TOOL_IDS).toContain(id);
    }
    for (const retired of ['hb-http', 'hb-browse', 'hb-recon-js-subdomains']) {
      expect(AIRGAP_BASE_TOOL_IDS).not.toContain(retired);
    }

    // Offline role (final_gate / Var 06 web_broad): only hb-state, hb-finding, hb-js-decompile
    const offlineAllowed = resolveAirgapRestrictToolIds(
      [
        'read-cli',
        'hb-state',
        'hb-finding',
        'hb-js-decompile',
        'structured-output-cli',
        'hb-http', // retired -> stripped by ceiling
      ],
      undefined
    );
    expect(offlineAllowed).toEqual([
      'read-cli',
      'hb-state',
      'hb-finding',
      'hb-js-decompile',
      'structured-output-cli',
    ]);
    expect(offlineAllowed).not.toContain('hb-race-burst');
    expect(offlineAllowed).not.toContain('hb-http');

    // Variant 01 CLI baseline: omits all hb_* tools cleanly
    const cliAllowed = resolveAirgapRestrictToolIds(
      ['read-cli', 'execute-cli', 'script-cli'],
      MissionV2SessionKind.Agent
    );
    expect(cliAllowed).toEqual(['read-cli', 'execute-cli', 'script-cli']);
    expect(cliAllowed.some((id) => id.startsWith('hb-'))).toBe(false);
  });

  test('buildGatewayPayload maps all 6 live native tools to canonical gateway NDJSON ops', () => {
    const auth = { capToken: 'tok-1', sessionId: 's-1', sessionTitle: 'web_deep' };
    expect(
      buildGatewayPayload('hb-state', { op: 'obs_get', flow_id: 'flow_123' }, auth)
    ).toEqual({
      op: 'obs_get',
      token: 'tok-1',
      session_id: 's-1',
      session_title: 'web_deep',
      flow_id: 'flow_123',
    });
    expect(
      buildGatewayPayload('hb-state', { op: 'obs_list', filter: '/api/', limit: 10 }, auth)
    ).toMatchObject({ op: 'obs_list', filter: '/api/', limit: 10 });
    expect(
      buildGatewayPayload('hb-state', { op: 'session_set', actor: 'user_a', cookies: { session: 'tok_a' } }, auth)
    ).toMatchObject({ op: 'session_set', actor: 'user_a', cookies: { session: 'tok_a' } });
    expect(
      buildGatewayPayload('hb-state', { op: 'session_check', actor: 'user_a' }, auth)
    ).toMatchObject({ op: 'session_check', actor: 'user_a' });
    expect(
      buildGatewayPayload('hb-state', { op: 'graph_summary' }, auth)
    ).toMatchObject({ op: 'graph_summary' });
    expect(
      buildGatewayPayload('hb-state', { op: 'prim_add', kind: 'authz', summary: 'x', gives: ['y'] }, auth)
    ).toMatchObject({ op: 'prim_add', kind: 'authz', summary: 'x', gives: ['y'] });
    expect(
      buildGatewayPayload('hb-state', { op: 'hyp_add', subsystem: 'auth', claim: 'z', priority: 0.9 }, auth)
    ).toMatchObject({ op: 'hyp_add', subsystem: 'auth', claim: 'z', priority: 0.9 });
    expect(
      buildGatewayPayload('hb-finding', { op: 'verdict_set', candidate_id: 3 }, auth)
    ).toMatchObject({ op: 'verdict', candidate_id: 3 });
    expect(
      buildGatewayPayload('hb-sweep-authz-fk-workflow', { op: 'fk_graft', flow_id: 'f1' }, auth)
    ).toMatchObject({ op: 'sweep', kind: 'fk_graft', flow_id: 'f1' });
    expect(
      buildGatewayPayload('hb-race-burst', { flow_id: 'f2', actor: 'user_b', count: 5 }, auth)
    ).toMatchObject({ op: 'race', flow_id: 'f2', actor: 'user_b', count: 5 });
    expect(
      buildGatewayPayload('hb-oob-canary', { op: 'new', label: 'ssrf' }, auth)
    ).toMatchObject({ op: 'oob_new', label: 'ssrf' });
    expect(
      buildGatewayPayload('hb-oob-canary', { op: 'list' }, auth)
    ).toMatchObject({ op: 'oob_list' });
    expect(
      buildGatewayPayload('hb-oob-canary', { op: 'poll', probe_id: 'oob_1', wait_seconds: 10 }, auth)
    ).toMatchObject({ op: 'oob_poll', probe_id: 'oob_1', wait_seconds: 10 });
    expect(
      buildGatewayPayload('hb-state', { op: 'session_import', actor: 'user_a', flow_id: 'flow_1' }, auth)
    ).toMatchObject({ op: 'session_import', actor: 'user_a', flow_id: 'flow_1' });
    expect(
      buildGatewayPayload('hb-js-decompile', { op: 'js_decompile' }, auth)
    ).toMatchObject({ op: 'js_decompile' });
    expect(
      buildGatewayPayload('hb-js-decompile', { op: 'js_extract', filter: 'admin' }, auth)
    ).toMatchObject({ op: 'js_extract', filter: 'admin' });
  });

  test('callHackbotGateway speaks NDJSON over AF_UNIX socket', async () => {
    const sockPath = path.join(tmpDir, 'hb.sock');
    const received: Record<string, unknown>[] = [];
    const server = net.createServer((conn) => {
      conn.setEncoding('utf8');
      let buf = '';
      conn.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          const req = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
          received.push(req);
          conn.end(`${JSON.stringify({ ok: true, echo_op: req.op })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const reply = await callHackbotGateway(
        { op: 'status', token: 'cap-xyz' },
        { socketPath: sockPath }
      );
      expect(reply).toEqual({ ok: true, echo_op: 'status' });
      expect(received).toEqual([{ op: 'status', token: 'cap-xyz' }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
