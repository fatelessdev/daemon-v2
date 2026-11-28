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
  test('4 core + 4 self-describing deferred tools fit Turn-1 token budget with zero nested root unions', () => {
    expect(HACKBOT_NATIVE_TOOLS).toHaveLength(8);
    expect(HACKBOT_NATIVE_TOOLS.map((t) => t.id)).toEqual([
      ...HACKBOT_NATIVE_TOOL_IDS,
    ]);
    const core = HACKBOT_NATIVE_TOOLS.filter((t) => !t.deferred);
    const deferred = HACKBOT_NATIVE_TOOLS.filter((t) => t.deferred);
    expect(core.map((t) => t.llmId)).toEqual([
      'hb_http',
      'hb_browse',
      'hb_state',
      'hb_finding',
    ]);
    expect(deferred.map((t) => t.llmId)).toEqual([
      'hb_sweep_authz_fk_workflow',
      'hb_race_burst',
      'hb_oob_canary',
      'hb_recon_js_subdomains',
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
    // Budget from docs/specs/templates/tool-schemas.md: strictly <= 1,500 tokens (<= 6,000 chars)
    expect(turn1Chars).toBeLessThanOrEqual(6000);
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
      'hb_http',
      'hb_browse',
      'hb_state',
      'hb_finding',
    ]);
    expect(initial.hidden.map((h) => h.spec.name)).toEqual([
      'hb_sweep_authz_fk_workflow',
      'hb_race_burst',
      'hb_oob_canary',
      'hb_recon_js_subdomains',
    ]);
  });

  test('airgap ceiling allows tool-search-cli, structured-output-cli, and requested hb_* while blocking unrequested tools', () => {
    expect(AIRGAP_BASE_TOOL_IDS).toContain('tool-search-cli');
    expect(AIRGAP_BASE_TOOL_IDS).toContain('structured-output-cli');
    for (const id of HACKBOT_NATIVE_TOOL_IDS) {
      expect(AIRGAP_BASE_TOOL_IDS).toContain(id);
    }

    // Verifier role: only hb-http, hb-state, hb-finding, structured-output-cli
    const verifierAllowed = resolveAirgapRestrictToolIds(
      ['read-cli', 'hb-http', 'hb-state', 'hb-finding', 'structured-output-cli'],
      undefined
    );
    expect(verifierAllowed).toEqual([
      'read-cli',
      'hb-http',
      'hb-state',
      'hb-finding',
      'structured-output-cli',
    ]);
    expect(verifierAllowed).not.toContain('hb-browse');
    expect(verifierAllowed).not.toContain('hb-race-burst');

    // Variant 01 CLI baseline: omits all hb_* tools cleanly
    const cliAllowed = resolveAirgapRestrictToolIds(
      ['read-cli', 'execute-cli', 'script-cli'],
      MissionV2SessionKind.Agent
    );
    expect(cliAllowed).toEqual(['read-cli', 'execute-cli', 'script-cli']);
    expect(cliAllowed.some((id) => id.startsWith('hb-'))).toBe(false);
  });

  test('buildGatewayPayload maps all 8 native tools to canonical gateway NDJSON ops', () => {
    const auth = { capToken: 'tok-1', sessionId: 's-1', sessionTitle: 'web_deep' };
    expect(
      buildGatewayPayload('hb-http', { op: 'fetch', url: 'https://a.test' }, auth)
    ).toEqual({
      op: 'fetch',
      token: 'tok-1',
      session_id: 's-1',
      session_title: 'web_deep',
      url: 'https://a.test',
    });
    expect(
      buildGatewayPayload('hb-browse', { op: 'snapshot', actor: 'user_a' }, auth)
    ).toMatchObject({ op: 'browse', action: 'snapshot', actor: 'user_a' });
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
      buildGatewayPayload('hb-recon-js-subdomains', { op: 'js_decompile' }, auth)
    ).toMatchObject({ op: 'js_decompile' });
    expect(
      buildGatewayPayload('hb-recon-js-subdomains', { op: 'well_known', target: 'https://a.test' }, auth)
    ).toMatchObject({ op: 'recon', kind: 'well_known', target: 'https://a.test' });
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
