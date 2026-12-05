import type { SkillActivationEvent } from '../types.ts';

/** OTLP span attribute key carrying the verified Factory organization ID. */
export const FACTORY_ORG_ID_SPAN_ATTRIBUTE = 'factory.org.id' as const;

/** OTLP attribute key that carries each event field on `cli.skill_activation`. */
export const SKILL_ACTIVATION_ATTRIBUTES = {
  activationId: 'skill.activation_id',
  skillName: 'skill.name',
  skillLocation: 'skill.location',
  activationSource: 'skill.activation_source',
  sessionId: 'session.id',
  telemetryGranularity: 'telemetry.granularity',
  missionId: 'factory.mission.id',
  missionRole: 'factory.mission.role',
  missionV2Id: 'factory.mission_v2.id',
  missionV2Role: 'factory.mission_v2.role',
} as const satisfies Partial<Record<keyof SkillActivationEvent, string>>;

/**
 * Closed vocabulary admitted to Factory telemetry, not a skill registry.
 * Runtime metadata cannot establish builtin provenance. Private overrides
 * sharing a name can disclose only one of these approved literals.
 */
export const FACTORY_SKILL_NAMES: ReadonlySet<string> = new Set([
  'agent-browser',
  'automation-memory',
  'autoresearch',
  'browse-wiki',
  'build-ios-apps',
  'cve-remediation',
  'dataset-create',
  'dataset-maintenance',
  'dataset-update',
  'deep-security-review',
  'define-mission-skills',
  'eval-hillclimb',
  'eval-runs',
  'excel',
  'fault-line',
  'fix-pull-request',
  'incident',
  'init',
  'install-code-review',
  'install-qa',
  'install-triage',
  'install-wiki',
  'learn-review-guidelines',
  'migrate',
  'mission-planning',
  'mission-worker-base',
  'pdf-document',
  'powerpoint',
  'pr-risk-assessment',
  'pull-request-layer-manifest',
  'refactoring-playbook',
  'review',
  'scrutiny-validator',
  'security-review',
  'session-navigation',
  'setup-environment',
  'shared-context',
  'simplify',
  'tui-application-playbook',
  'tuistory',
  'user-testing-validator',
  'visualize',
  'wiki',
  'wiki-video-gen',
  'word-document',
  'workstream-ledger',
]);
