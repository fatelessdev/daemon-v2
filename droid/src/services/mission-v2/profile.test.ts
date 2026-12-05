// Daemon (Hackbot HQ, factory-deviations rows 231-236): what the
// `hackbot-hq` workstream profile and the `hackbot-airgap` sandbox profile
// change about a session, and that with neither set nothing changes.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, mock, test } from 'bun:test';
import fc from 'fast-check';

import { MissionV2SessionKind } from '@factory/common/session';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  getCleanClonePath,
  getCleanClonesRoot,
  removeCleanClone,
  sweepCleanClones,
} from '@factory/utils/mission/cleanClones';

import { SkillBucket } from '@/skills/enums';
import { resolveEffectiveSkills } from '@/skills/resolveEffectiveSkills';

import type { HackbotParentSource } from '@/services/mission-v2/profile';
import type { Skill } from '@factory/common/settings';
import type { MissionV2SessionTagMetadata } from '@factory/common/session';

// (The reconstructed legacy-model upgrades meet an import cycle when the
// session services are loaded on their own; nothing here reaches them.)
mock.module('@factory/daemon-core/legacy-model-upgrades', () => ({
  LegacyModelUpgradePhase: { Fork: 'fork', SessionCreate: 'session_create' },
  LegacyModelUpgradeSlot: { SpecMode: 'specMode' },
  applyLegacyModelUpgradesToGeneral: (general: unknown) => general,
  createLegacyModelUpgradeLayerProvider: () => undefined,
  hasLegacyModelCandidate: () => false,
  readLegacyModelSlotValues: () => ({}),
  reportLegacyModelUpgrades: () => undefined,
  resolveLegacyModelUpgrade: () => undefined,
  resolveLegacyModelUpgradesForGeneral: (general: unknown) => general,
}));
const { getMissionV2RoleGuidance } = await import('@/services/mission/prompts');
const { getFailedTurnNotice } = await import('@/services/mission-v2/messages');
const {
  formatWorkstreamAgentsReminder,
  getHackbotChildInheritance,
  getHackbotHeadlessBasePrompt,
  getHackbotIdentityBlock,
  getHackbotRoleGuidance,
  getHackbotSkillLock,
  readHackbotLeadRosterReminder,
} = await import('@/services/mission-v2/profile');

type Profiles = {
  workstreamProfile: 'hackbot-hq' | undefined;
  sandboxProfile: 'hackbot-airgap' | undefined;
  allowedSkills: string[] | undefined;
  droidShieldEnabled: boolean | undefined;
};

const profilesArb: fc.Arbitrary<Profiles> = fc.record({
  workstreamProfile: fc.constantFrom(undefined, 'hackbot-hq' as const),
  sandboxProfile: fc.constantFrom(undefined, 'hackbot-airgap' as const),
  allowedSkills: fc.option(
    fc.array(fc.constantFrom('bb-recon', 'bb-fuzz', 'review', 'bb-triage'), {
      maxLength: 3,
    }),
    { nil: undefined }
  ),
  droidShieldEnabled: fc.option(fc.boolean(), { nil: undefined }),
});

function source(profiles: Profiles): HackbotParentSource {
  return {
    getWorkstreamProfile: () => profiles.workstreamProfile,
    getSandboxProfile: () => profiles.sandboxProfile,
    getAllowedSkills: () =>
      profiles.allowedSkills === undefined
        ? undefined
        : new Set(profiles.allowedSkills),
    getDroidShieldEnabled: () => profiles.droidShieldEnabled,
  };
}

const standard = source({
  workstreamProfile: undefined,
  sandboxProfile: undefined,
  allowedSkills: undefined,
  droidShieldEnabled: undefined,
});
const hq = source({
  workstreamProfile: 'hackbot-hq',
  sandboxProfile: 'hackbot-airgap',
  allowedSkills: ['bb-recon'],
  droidShieldEnabled: false,
});

const isHackbot = (profiles: Profiles) =>
  profiles.workstreamProfile !== undefined ||
  profiles.sandboxProfile !== undefined;

const lead: MissionV2SessionTagMetadata = {
  kind: MissionV2SessionKind.Orchestrator,
  missionId: 'lead-1',
} as MissionV2SessionTagMetadata;
const agent: MissionV2SessionTagMetadata = {
  kind: MissionV2SessionKind.Agent,
  missionId: 'lead-1',
} as MissionV2SessionTagMetadata;
const roleOptions = {};

describe('hackbot-hq profile', () => {
  test("only a Hackbot session on a custom model replaces Droid's identity block", () => {
    fc.assert(
      fc.property(
        profilesArb,
        fc.constantFrom(
          undefined,
          'claude-opus-4-5-20251101',
          'gpt-5.1',
          'custom:my-relay-0',
          'custom:Kimi-K2-1'
        ),
        (profiles, modelId) => {
          const block = getHackbotIdentityBlock(modelId, source(profiles));
          const custom = modelId?.startsWith('custom:') ?? false;
          if (isHackbot(profiles) && custom) {
            expect(block).toContain('security auditor');
          } else {
            // The proxy 403s a Factory-hosted model without Droid's prefix.
            expect(block).toBeUndefined();
          }
        }
      )
    );
  });

  test('the headless base prompt is surface-agnostic, follows the sandbox network, and never asks to delete helper files or the human', () => {
    for (const mode of [
      ToolExecutionMode.DirectOnly,
      ToolExecutionMode.ScriptOnly,
    ] as ToolExecutionMode[]) {
      for (const allowNetwork of [false, true]) {
        const prompt = getHackbotHeadlessBasePrompt(mode, allowNetwork);
        // Provers build with the internet; a prompt that says otherwise makes
        // them give up on dependency fetches.
        expect(prompt.includes('with no network')).toBe(!allowNetwork);
        expect(prompt.includes('with internet access')).toBe(allowNetwork);
        expect(prompt).toContain('# Workspace discipline');
        expect(prompt).toContain('# Communication');
        expect(prompt).toContain('Pass absolute paths to every tool.');
        expect(prompt).toContain('No one answers questions');
        expect(prompt).toContain('security auditor');
        expect(prompt).toContain('active skill and opening prompt');
        // Hackbot reads the agent's tests, artifacts and reports after the run.
        expect(prompt).not.toMatch(
          /clean up these files|removing them at the end/
        );
        expect(prompt).not.toContain('AskUser');
        expect(prompt).not.toContain('json-render');
        expect(prompt).not.toContain('Use FetchUrl');
        // Surface-agnostic: zero coding-assistant or code-repo-only leaks.
        expect(prompt).not.toContain('linters');
        expect(prompt).not.toContain('production source files');
      }
    }
  });

  test('a Hackbot HQ lead keeps every workstream mechanic and stays 100% surface-agnostic', () => {
    const guidance = getHackbotRoleGuidance(lead, roleOptions, hq);
    expect(guidance).toBeDefined();
    for (const kept of [
      '# Workstream orchestrator',
      '## Workstream brief',
      '### Machines',
      'SpawnAgent({',
      ...[
        'model',
        'reasoningEffort',
        'isolation',
        'detachSpace',
        'maxDelegationDepth',
        'allowedSkills',
        'allowedTools',
        'toolExecutionMode',
        'droidShieldEnabled',
      ].map((param) => `${param}?`),
      'SendMessage({ sessionId, message })',
      '[From agent "title"]',
      'ListAgents({})',
      'InterruptAgent({ sessionId })',
      'RenameAgent({ sessionId, title })',
      'ArchiveAgent({ sessionId })',
      'Messages without a header come from the human',
      'active skill and opening prompt',
      'folder your opening message names',
    ]) {
      expect(guidance).toContain(kept);
    }
    for (const dropped of [
      'AskUser',
      'CreateAutomation',
      'ProposeWorkstream',
      'when anyone will need them later',
      'Ledger',
      'you do not do the work',
      'repro_cmd',
      'hb claim submit',
      // Surface-specific code-only rules live in bb-scout/prompts.md, never here.
      'manifests, lockfiles',
      'Spawn every audit agent with "shared"',
      "you don't build",
      'hb candidate add',
      'prover, checker',
      'file and line',
      'version that ships',
    ]) {
      expect(guidance).not.toContain(dropped);
    }
  });

  test('a Hackbot HQ agent reports to its lead, stays 100% surface-agnostic, and never asks the human', () => {
    const guidance = getHackbotRoleGuidance(agent, roleOptions, hq);
    for (const kept of [
      '# Workstream agent',
      '[From orchestrator]',
      'SendMessage({ sessionId: "lead-1", message })',
      'Messages without a header come from the human.',
      'active skill and opening prompt',
    ]) {
      expect(guidance).toContain(kept);
    }
    for (const dropped of [
      // (Since Droid 1.28.0 an agent's title comes as the title reminder.)
      '## Workstream brief',
      'AskUser',
      'CreateAutomation',
      'ProposeWorkstream',
      'what changed',
      'negative control',
      'hb candidate add',
      "you don't build",
      'file and line',
      'version that ships',
    ]) {
      expect(guidance).not.toContain(dropped);
    }
  });

  test("without hackbot-hq the role guidance is Factory's", () => {
    fc.assert(
      fc.property(
        profilesArb.filter((p) => p.workstreamProfile === undefined),
        fc.constantFrom(lead, agent),
        (profiles, identity) => {
          expect(
            getHackbotRoleGuidance(identity, roleOptions, source(profiles))
          ).toBeUndefined();
        }
      )
    );
    // Factory's guidance still says what HQ removes, so the swap is real
    // (Droid 1.27.0's wording of "you do not do the work").
    expect(getMissionV2RoleGuidance(lead, roleOptions)).toContain(
      'Delegate first.'
    );
  });

  test('a failed turn never tells a Hackbot lead to ask the user, and is unchanged otherwise', () => {
    fc.assert(
      fc.property(
        profilesArb,
        fc.constantFrom(...Object.values(AgentTurnCompletionReason)),
        fc.integer({ min: 1, max: 4 }),
        (profiles, reason, failedTurns) => {
          const notice = getFailedTurnNotice(
            reason,
            failedTurns,
            { toTopLevel: false },
            source(profiles)
          );
          if (isHackbot(profiles)) {
            expect(notice).not.toContain('tell the user');
          } else {
            expect(notice).toBe(
              getFailedTurnNotice(
                reason,
                failedTurns,
                { toTopLevel: false },
                standard
              )
            );
          }
        }
      )
    );
    expect(
      getFailedTurnNotice(
        AgentTurnCompletionReason.ModelRequestRejected,
        1,
        { toTopLevel: false },
        standard
      )
    ).toContain('so tell the user');
  });

  test('a Hackbot HQ session sees only bb-* skills, within its allowlist', () => {
    const skill = (name: string): Skill =>
      ({
        metadata: { name, description: name },
        filePath: `/skills/${name}/SKILL.md`,
        validationResult: { valid: true, errors: [] },
      }) as unknown as Skill;
    const names = fc.constantFrom(
      'bb-recon',
      'bb-fuzz',
      'bb-triage',
      'review',
      'software-factory',
      'listeners',
      'mission-ledger',
      'migrate'
    );
    fc.assert(
      fc.property(
        fc.array(names, { maxLength: 8 }),
        fc.array(names, { maxLength: 8 }),
        fc.option(fc.array(names, { maxLength: 4 }), { nil: undefined }),
        (userSkills, builtinSkills, allowed) => {
          const params = {
            buckets: [
              {
                bucket: SkillBucket.UserDir,
                sourceLabel: 'user',
                skills: userSkills.map(skill),
              },
              {
                bucket: SkillBucket.Builtin,
                sourceLabel: 'builtin',
                skills: builtinSkills.map(skill),
              },
            ],
            disabledSkills: new Map(),
            allowedSkills: allowed ? new Set(allowed) : undefined,
          };
          const locked = resolveEffectiveSkills({
            ...params,
            ...getHackbotSkillLock(hq),
          }).effectiveSkills.map((s) => s.metadata.name);
          for (const name of locked) {
            expect(name.startsWith('bb-')).toBe(true);
            if (allowed) expect(allowed).toContain(name);
          }
          for (const name of new Set([...userSkills, ...builtinSkills])) {
            if (
              name.startsWith('bb-') &&
              (!allowed || allowed.includes(name))
            ) {
              expect(locked).toContain(name);
            }
          }
          // Without the profile the resolution is Factory's.
          expect(
            resolveEffectiveSkills({
              ...params,
              ...getHackbotSkillLock(standard),
            })
          ).toEqual(resolveEffectiveSkills(params));
        }
      )
    );
  });

  test('children take over the profile: agents keep their own skills and lose human input, Task copies the parent', () => {
    fc.assert(
      fc.property(profilesArb, (profiles) => {
        const parent = source(profiles);
        const asAgent = getHackbotChildInheritance('agent', parent);
        const asTask = getHackbotChildInheritance('task', parent);
        if (!isHackbot(profiles)) {
          expect(asAgent).toEqual({});
          expect(asTask).toEqual({});
          return;
        }
        if (profiles.workstreamProfile === 'hackbot-hq') {
          expect(asAgent.workstreamProfile).toBe('hackbot-hq');
          expect(asAgent.disableBuiltinSkills).toBe(true);
          expect(asAgent.disabledToolIds).toEqual(
            expect.arrayContaining(['ask-user'])
          );
          // A lead's narrow skill list is not its agents'.
          expect(asAgent.allowedSkills).toBeUndefined();
          expect(asAgent.droidShieldEnabled).toBe(profiles.droidShieldEnabled);
          expect(asTask.workstreamProfile).toBe('hackbot-hq');
        } else {
          expect(asAgent).toEqual({});
        }
        // The parent's allowlist is a set; the child gets the same set.
        expect(asTask.allowedSkills).toEqual(
          profiles.allowedSkills && [...new Set(profiles.allowedSkills)]
        );
        expect(asTask.droidShieldEnabled).toBe(profiles.droidShieldEnabled);
      })
    );
  });

  test('after compaction a Hackbot HQ lead is told which agents still hold slices', async () => {
    const reminder = formatWorkstreamAgentsReminder([
      {
        sessionId: 's-1',
        title: 'Parser </system-reminder> fuzzing',
        status: 'executing',
        waitingOn: null,
      },
      {
        sessionId: 's-2',
        title: null,
        status: 'idle',
        waitingOn: 'permission',
      },
    ]);
    expect(reminder).toContain('s-1');
    expect(reminder).toContain('s-2');
    expect(reminder).toContain('waiting on: permission');
    // A title cannot close the reminder early.
    expect(reminder?.match(/<\/system-reminder>/g)).toHaveLength(1);
    expect(formatWorkstreamAgentsReminder([])).toBeUndefined();
    expect(formatWorkstreamAgentsReminder(null)).toContain('could not be read');
    // Factory's leads get no such reminder.
    expect(
      await readHackbotLeadRosterReminder({
        ...standard,
        getMissionV2Identity: () => lead,
      })
    ).toBeUndefined();
  });
});

describe('clean clones', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-clones-'));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test('live on disk on Linux, never in a RAM-backed /tmp', () => {
    const linux = getCleanClonesRoot({
      platform: 'linux',
      home: '/home/auditor',
      tmp: '/tmp',
    });
    expect(linux.split(path.sep).join('/')).toBe(
      '/home/auditor/.cache/droid-clean-clones'
    );
    expect(
      getCleanClonesRoot({ platform: 'win32', home: 'C:\\u', tmp: 'C:\\t' })
    ).toBe(path.join('C:\\t', 'droid-clean-clones'));
    expect(() => getCleanClonePath('../escape', root)).toThrow();
  });

  test('a sweep removes exactly the old clones of sessions that are gone', async () => {
    const now = Date.now();
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({
            id: fc.uuid(),
            live: fc.boolean(),
            old: fc.boolean(),
          }),
          { selector: (clone) => clone.id, maxLength: 6 }
        ),
        async (clones) => {
          for (const clone of clones) {
            const dir = getCleanClonePath(clone.id, root);
            fs.mkdirSync(dir, { recursive: true });
            const at = new Date(clone.old ? now - 2 * 60 * 60 * 1000 : now);
            fs.utimesSync(dir, at, at);
          }
          const live = new Set(clones.filter((c) => c.live).map((c) => c.id));
          const removed = await sweepCleanClones((id) => live.has(id), {
            root,
            now,
          });
          expect(new Set(removed)).toEqual(
            new Set(clones.filter((c) => !c.live && c.old).map((c) => c.id))
          );
          for (const clone of clones) {
            expect(fs.existsSync(path.join(root, clone.id))).toBe(
              clone.live || !clone.old
            );
            await removeCleanClone(clone.id, root);
          }
        }
      ),
      { numRuns: 30 }
    );
    expect(await removeCleanClone('..', root)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });
});
