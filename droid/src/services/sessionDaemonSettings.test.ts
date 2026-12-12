import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import fc from 'fast-check';

import type { HbSandbox } from '@/sandbox/hackbotAirgapPolicy';
import { getSessionService } from '@/services/SessionService';

const nonEmptyToken = fc.stringMatching(/^[a-zA-Z0-9._:/-]{1,24}$/);

const hookArb = fc.oneof(
  fc.record({ command: nonEmptyToken }),
  fc.record({
    command: nonEmptyToken,
    timeout: fc.integer({ min: 1, max: 600 }),
  })
);

const hbSandboxArb: fc.Arbitrary<HbSandbox> = fc
  .record(
    {
      allowNetwork: fc.boolean(),
      cacheDir: nonEmptyToken,
      toolsDir: nonEmptyToken,
      hostsFile: nonEmptyToken,
      readOnlyRoots: fc.array(nonEmptyToken, { maxLength: 3 }),
      writableRoots: fc.array(nonEmptyToken, { maxLength: 3 }),
      cgroupSlice: nonEmptyToken,
      cargoTargetDir: nonEmptyToken,
      surface: fc.constantFrom<'code' | 'web3' | 'web' | 'mobile'>(
        'code',
        'web3',
        'web',
        'mobile'
      ),
      proxyUrl: nonEmptyToken,
      proxyCaFile: nonEmptyToken,
      proxyNoProxy: fc.oneof(fc.constant(''), nonEmptyToken),
      socketPath: nonEmptyToken,
    },
    { requiredKeys: ['allowNetwork'] }
  );

describe('SessionService Daemon settings persistence', () => {
  test('createInactiveSessionWithId writes all nine Daemon fields identically to <id>.settings.json', async () => {
    const sessionService = getSessionService();

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          allowedSkills: fc.array(nonEmptyToken, { maxLength: 4 }),
          droidShieldEnabled: fc.boolean(),
          sandboxProfile: fc.constant<'hackbot-airgap'>('hackbot-airgap'),
          hbCapToken: nonEmptyToken,
          hbSandbox: hbSandboxArb,
          hbStopHook: hookArb,
          hbPreCompactHook: hookArb,
          orchestratorCompactionTokenLimit: fc.integer({
            min: 10_000,
            max: 1_000_000,
          }),
          workstreamProfile: fc.constant<'hackbot-hq'>('hackbot-hq'),
        }),
        async (daemonFields) => {
          const cwd = fs.mkdtempSync(
            path.join(os.tmpdir(), 'daemon-settings-handoff-')
          );
          const sessionId = randomUUID();
          let sessionDir: string | undefined;
          try {
            await sessionService.createInactiveSessionWithId({
              sessionId,
              cwd,
              initialSettings: daemonFields,
            });
            const files = await sessionService.getVisibleSessionFiles(sessionId);
            expect(files).not.toBeNull();
            sessionDir = path.dirname(files!.sessionSettingsPath);

            const persisted = JSON.parse(
              fs.readFileSync(files!.sessionSettingsPath, 'utf8')
            ) as Record<string, unknown>;

            expect({
              allowedSkills: persisted.allowedSkills,
              droidShieldEnabled: persisted.droidShieldEnabled,
              sandboxProfile: persisted.sandboxProfile,
              hbCapToken: persisted.hbCapToken,
              hbSandbox: persisted.hbSandbox,
              hbStopHook: persisted.hbStopHook,
              hbPreCompactHook: persisted.hbPreCompactHook,
              orchestratorCompactionTokenLimit:
                persisted.orchestratorCompactionTokenLimit,
              workstreamProfile: persisted.workstreamProfile,
            }).toEqual(daemonFields);
          } finally {
            fs.rmSync(cwd, { recursive: true, force: true });
            if (sessionDir) {
              fs.rmSync(sessionDir, { recursive: true, force: true });
            }
          }
        }
      ),
      { numRuns: 10 }
    );
  });
});
