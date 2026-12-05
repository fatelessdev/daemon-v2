// Daemon (factory-deviations row 199, the user's Q4 and session 39's "same
// as validator"): with no model saved, a mission's worker and validator run
// the orchestrator's model, not Factory's built-in CLAUDE_OPUS_5_5 /
// MISSION_VALIDATION_WORKER_MODEL (GPT_6_1_SOL), which a BYOK Droid can't run.
import { describe, expect, mock, test } from 'bun:test';
import fc from 'fast-check';

import { DEFAULT_GENERAL_SETTINGS } from '@factory/common/settings';
import { CLI_MODELS } from '@factory/utils/llm';

// (The reconstructed legacy-model upgrades meet an import cycle when
// SettingsService is loaded on its own; nothing here reaches them.)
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
const { getSettingsService } = await import('./SettingsService');
const { resolveMissionModelSettings } = await import('@factory/daemon-core/utils/settings');

describe('the mission worker and validator models', () => {
  test('are the ones saved, else the orchestrator model, as the daemon reports them', () => {
    const service = getSettingsService();
    const model = fc.option(fc.constantFrom(...CLI_MODELS), { nil: undefined });
    fc.assert(
      fc.property(model, model, model, (orchestrator, worker, validator) => {
        service.resetForTesting();
        // As the hierarchy merges them: the built-in level, then the user's.
        const missionModelSettings = {
          ...DEFAULT_GENERAL_SETTINGS.missionModelSettings,
          ...(worker ? { workerModel: worker } : {}),
          ...(validator ? { validationWorkerModel: validator } : {}),
        };
        (service as unknown as { settings: object }).settings = {
          general: {
            ...DEFAULT_GENERAL_SETTINGS,
            ...(orchestrator ? { missionOrchestratorModel: orchestrator } : {}),
            missionModelSettings,
          },
        };
        const orchestrates = service.getMissionOrchestratorModel();
        const works = worker ?? orchestrates;
        const validates = validator ?? orchestrates;
        expect(service.getMissionWorkerModel()).toBe(works);
        expect(service.getMissionValidationWorkerModel()).toBe(validates);
        const settings = service.getMissionModelSettings();
        expect(settings.workerModel).toBe(works);
        expect(settings.validationWorkerModel).toBe(validates);
        // What daemon.get_default_settings answers (`missionSettings`), the
        // orchestrator's model given as the runner takes it.
        const reported = resolveMissionModelSettings(missionModelSettings, orchestrator ?? orchestrates);
        expect(reported.workerModel).toBe(works);
        expect(reported.validationWorkerModel).toBe(validates);
      })
    );
  });
});
