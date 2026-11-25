// Daemon (Hackbot ADR-0003, factory-deviations row 229): an airgapped
// session's file tools reach nothing outside the run's folder, symlinks
// included, and never a credential or Hackbot/Daemon state path; its tool
// allowlist is never open and never wider than its role's tiers.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';

import { MissionV2SessionKind } from '@factory/common/session';
import { fetchUrlTool } from '@factory/droid-core/tools/definitions/web/fetchUrlTool';
import { webSearchTool } from '@factory/droid-core/tools/definitions/web/webSearchTool';

import { partitionDeferredTools } from '@/agent/deferredTools';
import {
  AIRGAP_AGENT_TOOL_IDS,
  AIRGAP_BASE_TOOL_IDS,
  AIRGAP_LEAD_TOOL_IDS,
  AIRGAP_SUBAGENT_TOOL_IDS,
  airgapPathDenial,
  buildAirgapBwrapArgv,
  resolveAirgapRestrictToolIds,
  shouldSearchWebLocally,
  staysDeferred,
} from '@/sandbox/hackbotAirgapPolicy';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hb-airgap-')));
const home = path.join(root, 'home');
const cwd = path.join(home, 'hackbot', 'var', 'runs', 'r1');
const sibling = path.join(home, 'hackbot', 'var', 'runs', 'r2');
for (const dir of [cwd, sibling, path.join(home, '.ssh'), path.join(cwd, 'src')]) {
  fs.mkdirSync(dir, { recursive: true });
}
// A link inside the run's folder that points out of it; a junction needs no
// privilege on Windows.
fs.symlinkSync(sibling, path.join(cwd, 'escape'), 'junction');

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function within(child: string, parent: string): boolean {
  const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const segment = fc.constantFrom(
  '..',
  '.',
  'src',
  'escape',
  'notes.md',
  '.ssh',
  '.netrc',
  '.config',
  'r2',
  'ipc-token'
);

describe('hackbot-airgap', () => {
  test('a path it allows lies in the run folder, symlinks resolved, and names no credential', () => {
    fc.assert(
      fc.property(
        fc.array(segment, { maxLength: 6 }),
        fc.constantFrom(cwd, home, root, sibling),
        (segments, base) => {
          const target = path.join(base, ...segments);
          if (airgapPathDenial(target, cwd, home) !== null) return;
          // What the path really names once every link on it is followed.
          let real = path.resolve(target);
          const rest: string[] = [];
          while (!fs.existsSync(real)) {
            rest.unshift(path.basename(real));
            real = path.dirname(real);
          }
          real = path.join(fs.realpathSync.native(real), ...rest);
          expect(within(real, cwd)).toBe(true);
          const names = path.relative(cwd, real).split(path.sep);
          for (const name of ['.netrc', 'ipc-token']) {
            expect(names).not.toContain(name);
          }
        }
      ),
      { numRuns: 500 }
    );
  });

  test('the allowlist is never empty and never wider than the role allows', () => {
    const universe = [
      ...AIRGAP_BASE_TOOL_IDS,
      ...AIRGAP_SUBAGENT_TOOL_IDS,
      ...AIRGAP_LEAD_TOOL_IDS,
      'fetch_url',
      'web_search',
      'create-listener',
      'ask-user',
      'propose-workstream',
      'search_sessions_cli',
      'mcp_zeron_create_chat',
    ];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...universe), { maxLength: 12 }),
        fc.constantFrom(
          undefined,
          MissionV2SessionKind.Orchestrator,
          MissionV2SessionKind.Agent
        ),
        (requested, kind) => {
          const role =
            kind === MissionV2SessionKind.Orchestrator
              ? AIRGAP_LEAD_TOOL_IDS
              : kind === MissionV2SessionKind.Agent
                ? AIRGAP_AGENT_TOOL_IDS
                : [];
          const ceiling = new Set([
            ...AIRGAP_BASE_TOOL_IDS,
            ...AIRGAP_SUBAGENT_TOOL_IDS,
            ...role,
          ]);
          const allowed = resolveAirgapRestrictToolIds(requested, kind);
          expect(allowed.length).toBeGreaterThan(0);
          // No page body and no listener (it needs the shared folder) ever
          // reaches an airgapped run; WebSearch does unless narrowed away.
          expect(allowed).not.toContain('fetch_url');
          expect(allowed).not.toContain('create-listener');
          if (requested.length === 0 || requested.includes('web_search')) {
            expect(allowed).toContain('web_search');
          }
          for (const id of allowed) expect(ceiling.has(id)).toBe(true);
          for (const id of allowed) {
            if (requested.some((r) => ceiling.has(r))) {
              expect(requested).toContain(id);
            }
          }
        }
      ),
      { numRuns: 500 }
    );
  });

  test('WebSearch reaches the model with its schema from the first turn, only when airgapped', () => {
    const descriptors = (airgapped: boolean) =>
      [webSearchTool, fetchUrlTool].map((tool) => ({
        spec: {
          name: tool.llmId ?? tool.id,
          description: tool.description,
          input_schema: tool.inputSchema,
        },
        ...(staysDeferred(tool, airgapped) ? { deferred: true } : {}),
      }));
    const webSearchName = webSearchTool.llmId ?? webSearchTool.id;
    expect(webSearchTool.id).toBe('web_search');
    expect(webSearchTool.deferred).toBe(true);
    const airgapped = partitionDeferredTools(descriptors(true), new Set());
    expect(airgapped.exposed.map((spec) => spec.name)).toContain(webSearchName);
    // Factory's own sessions keep it behind ToolSearch.
    const standard = partitionDeferredTools(descriptors(false), new Set());
    expect(standard.exposed.map((spec) => spec.name)).not.toContain(
      webSearchName
    );
    expect(standard.hidden.map((tool) => tool.spec.name)).toContain(
      webSearchName
    );
  });

  test('an airgapped run never sends WebSearch to Factory, and a signed-in standard session still does', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (airgapEnabled, hasFactoryAuth) => {
        expect(
          shouldSearchWebLocally({
            airgappedSession: true,
            airgapEnabled,
            hasFactoryAuth,
          })
        ).toBe(true);
        // A daemon with no Factory sign-in has no route to Factory either.
        expect(
          shouldSearchWebLocally({
            airgappedSession: false,
            airgapEnabled,
            hasFactoryAuth: false,
          })
        ).toBe(true);
      })
    );
    expect(
      shouldSearchWebLocally({
        airgappedSession: false,
        airgapEnabled: false,
        hasFactoryAuth: true,
      })
    ).toBe(false);
  });

  test('offline forge finds the pre-fetched solc builds where HOME puts them', () => {
    const argv = buildAirgapBwrapArgv({
      cwd: '/work/run',
      command: ['true'],
      capToken: undefined,
      home: '/home/auditor',
    });
    const bind = argv.findIndex(
      (arg, i) =>
        arg === '--ro-bind-try' &&
        argv[i + 1] === '/home/auditor/.svm' &&
        argv[i + 2] === '/tmp/.svm'
    );
    expect(bind).toBeGreaterThan(argv.indexOf('/tmp'));
    const home = argv.findIndex(
      (arg, i) => arg === '--setenv' && argv[i + 1] === 'HOME'
    );
    expect(argv[home + 2]).toBe('/tmp');
  });

  test('Go tools installed with go install run inside the sandbox', () => {
    const argv = buildAirgapBwrapArgv({
      cwd: '/work/run',
      command: ['true'],
      capToken: undefined,
      home: '/home/auditor',
    });
    const bind = argv.findIndex(
      (arg, i) =>
        arg === '--ro-bind-try' &&
        argv[i + 1] === '/home/auditor/go/bin' &&
        argv[i + 2] === '/opt/hb-cache/gobin'
    );
    expect(bind).toBeGreaterThan(-1);
    const pathIndex = argv.findIndex(
      (arg, i) => arg === '--setenv' && argv[i + 1] === 'PATH'
    );
    expect(argv[pathIndex + 2].split(':')).toContain('/opt/hb-cache/gobin');
  });
});
