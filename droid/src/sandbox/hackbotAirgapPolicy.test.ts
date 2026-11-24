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

import {
  AIRGAP_AGENT_TOOL_IDS,
  AIRGAP_BASE_TOOL_IDS,
  AIRGAP_LEAD_TOOL_IDS,
  AIRGAP_SUBAGENT_TOOL_IDS,
  airgapPathDenial,
  resolveAirgapRestrictToolIds,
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
});
