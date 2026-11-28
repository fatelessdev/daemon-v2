import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, mock, test } from 'bun:test';

mock.module('@factory/daemon-core/legacy-model-upgrades', () => ({
  LegacyModelUpgradePhase: { Fork: 'fork', SessionCreate: 'session_create' },
  LegacyModelUpgradeSlot: { SpecMode: 'specMode' },
  applyLegacyModelUpgradesToGeneral: (general: unknown) => general,
  createLegacyModelUpgradeLayerProvider: () => undefined,
  hasLegacyModelCandidate: () => false,
  readLegacyModelSlotValues: () => ({}),
  reportLegacyModelUpgrades: () => undefined,
  resolveLegacyModelUpgradesForGeneral: (general: unknown) => general,
}));

const {
  createLocalListenerConfig,
  findLocalListener,
  getLocalListenerOpeningPrompt,
} = await import('@/services/mission-v2/listeners');

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-listeners-'));
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('Hackbot v8 offline local-disk listeners', () => {
  test('creates listener.json, poll.py, triage.md, and state/cursor.json with zero cloud calls', async () => {
    const first = await createLocalListenerConfig({
      cwd: root,
      listenerId: 'lis-001',
      name: 'Hot Drop JS Diff',
      description: 'Watch bundle hashes for new routes and feature flags',
    });
    expect(first.slug).toBe('hot-drop-js-diff');

    for (const rel of [
      'listener.json',
      'poll.py',
      'triage.md',
      path.join('state', 'cursor.json'),
    ]) {
      const st = await fs.stat(path.join(first.dir, rel));
      expect(st.isFile()).toBe(true);
    }

    const found = await findLocalListener(root, 'lis-001');
    expect(found?.slug).toBe('hot-drop-js-diff');
    expect(found?.config.listenerId).toBe('lis-001');
    expect(found?.config.name).toBe('Hot Drop JS Diff');

    // Second listener with the same name gets a unique -2 suffix.
    const second = await createLocalListenerConfig({
      cwd: root,
      listenerId: 'lis-002',
      name: 'Hot Drop JS Diff',
      description: 'Second watcher',
    });
    expect(second.slug).toBe('hot-drop-js-diff-2');
    expect((await findLocalListener(root, 'lis-002'))?.slug).toBe(
      'hot-drop-js-diff-2'
    );
    expect(await findLocalListener(root, 'nonexistent')).toBeUndefined();

    // Headless opening prompt never asks to interview a human.
    const prompt = getLocalListenerOpeningPrompt({
      listenerId: 'lis-001',
      slug: first.slug,
      name: 'Hot Drop JS Diff',
      goal: 'Watch bundle hashes',
      dir: first.dir,
    });
    expect(prompt).toContain('headless');
    expect(prompt).not.toContain('interviewing the user');
  });
});
