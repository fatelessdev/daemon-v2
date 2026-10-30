import { setTimeout as delay } from 'node:timers/promises';

import { BackendRoute } from '@factory/common/api/backend';
import {
  ComputerProviderType,
  ComputerSchema,
  ComputerSource,
  ComputerStatus,
} from '@factory/common/api/v0/computers';
import { MISSION_ORCHESTRATOR_MACHINE_LABEL } from '@factory/common/session';
import { logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';
import {
  getHostIdentityAuthContext,
  getHostIdentityService,
} from '@factory/runtime/host';
import {
  findMissionMachine,
  normalizeMissionMachineLabel,
} from '@factory/utils/mission';

import { BackendClient } from '@/api/BackendClient';
import { getComputerById } from '@/api/computer';
import { getSandboxEnvironment } from '@/api/sandboxEnvironment';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { MissionTargetError } from '@/services/mission-v2/errors';

import type {
  Computer,
  CreateComputerRequestInput,
} from '@factory/common/api/v0/computers';
import type { MissionMachine } from '@factory/common/session';

const PROVISIONING_TIMEOUT_MS = 120_000;
const PROVISIONING_POLL_INTERVAL_MS = 1_000;

/**
 * The configured machine a SpawnAgent call runs on; undefined means the
 * orchestrator machine. An omitted target uses the mission's default machine
 * when that label still names a configured entry. The reserved orchestrator
 * label names the orchestrator machine unless an older mission configured a
 * machine with that label. An unknown target throws a model-readable error
 * listing the valid labels, so a mistyped target is corrected on the next call
 * instead of silently landing on the wrong machine.
 */
export function resolveSpawnAgentMachine({
  machines = [],
  defaultMachineLabel,
  target,
}: {
  machines?: readonly MissionMachine[];
  defaultMachineLabel?: string;
  target?: string;
}): MissionMachine | undefined {
  if (target === undefined) {
    return defaultMachineLabel === undefined
      ? undefined
      : findMissionMachine(machines, defaultMachineLabel);
  }
  const machine = findMissionMachine(machines, target);
  if (machine) return machine;
  if (
    normalizeMissionMachineLabel(target) === MISSION_ORCHESTRATOR_MACHINE_LABEL
  ) {
    return undefined;
  }
  if (machines.length === 0) {
    throw new MetaError(
      'This workstream has no other machines configured; omit target to run the agent on the orchestrator machine.',
      { reason: 'no_mission_machines', count: 0 }
    );
  }
  const labels = machines.map((candidate) => candidate.label);
  throw new MissionTargetError(
    'machine',
    findMissionMachine(machines, MISSION_ORCHESTRATOR_MACHINE_LABEL)
      ? labels
      : [...labels, MISSION_ORCHESTRATOR_MACHINE_LABEL]
  );
}

/** Auth-scoped registration lets remote agents route messages back to this host. */
export async function getMissionLocalComputerId(): Promise<string | undefined> {
  const remoteMachineId = getEnv().extras.remoteMachineId;
  if (remoteMachineId) return remoteMachineId;
  const auth = await getHostIdentityAuthContext(() =>
    getAuthedUser(getRuntimeAuthConfig())
  );
  if (!auth) return undefined;
  return (await getHostIdentityService().getComputerRegistration(auth))
    ?.computerId;
}

/** An existing remote machine must be addressable; never fall back to local execution. */
export async function getMissionComputer(
  computerId: string
): Promise<Computer> {
  const computer = await getComputerById(computerId);
  if (!computer) {
    throw new MetaError('The workstream computer was not found', {
      computerId,
      reason: 'unknown_computer',
    });
  }
  if (!computer.relayClientUrl) {
    throw new MetaError(
      'The workstream computer is not reachable; enable Remote Control or finish provisioning',
      {
        computerId,
        reason:
          computer.providerType === ComputerProviderType.Byom
            ? 'remote_access_disabled'
            : 'missing_relay_url',
      }
    );
  }
  if (computer.status === ComputerStatus.Error) {
    throw new MetaError('The workstream computer failed provisioning', {
      computerId,
      reason: 'computer_provisioning_failed',
    });
  }
  return computer;
}

/**
 * Uses the normal template-backed computer API under the caller's identity.
 * The computer is unlisted: it exists for this agent, so it stays out of the
 * Droid Computers lists and pickers and is reclaimed once idle.
 */
export async function provisionMissionComputer({
  templateId,
  sessionId,
  signal,
}: {
  templateId: string;
  sessionId: string;
  signal?: AbortSignal;
}): Promise<Computer> {
  const body: CreateComputerRequestInput = {
    name: `mission-agent-${sessionId}`,
    source: { kind: ComputerSource.Template, templateId, isListed: false },
  };
  const response = await new BackendClient().request({
    route: BackendRoute.CreateComputer,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    },
  });
  const parsed = ComputerSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new MetaError('Invalid workstream computer provisioning response', {
      reason: 'invalid_computer_response',
    });
  }
  let computer = parsed.data;
  const deadline = Date.now() + PROVISIONING_TIMEOUT_MS;
  while (computer.status === ComputerStatus.Provisioning) {
    if (signal?.aborted) throw new ToolAbortError();
    if (Date.now() >= deadline) {
      throw new MetaError(
        'Timed out provisioning the workstream computer; check its status in Computers',
        {
          computerId: computer.id,
          reason: 'computer_provisioning_timeout',
        }
      );
    }
    await delay(PROVISIONING_POLL_INTERVAL_MS);
    const current = await getComputerById(computer.id);
    if (!current) {
      throw new MetaError(
        'The workstream computer disappeared during provisioning',
        {
          computerId: computer.id,
          reason: 'computer_provisioning_failed',
        }
      );
    }
    computer = current;
  }
  if (computer.status !== ComputerStatus.Active || !computer.relayClientUrl) {
    throw new MetaError('The workstream computer failed provisioning', {
      computerId: computer.id,
      reason: 'computer_provisioning_failed',
    });
  }
  return computer;
}

/** A computer ID for this host still uses the local daemon, not a relay round trip. */
export async function getMissionDelegationTarget(
  computerId: string | null
): Promise<string | undefined> {
  if (!computerId || computerId === (await getMissionLocalComputerId()))
    return undefined;
  await getMissionComputer(computerId);
  return computerId;
}

/** How long the orchestrator's view of a template's repositories is trusted. */
const TEMPLATE_REPOSITORIES_TTL_MS = 5 * 60_000;

/**
 * `repositories` is undefined while a template has never been read or could
 * not be; a failed refresh keeps the last known names and waits a TTL.
 */
const templateRepositories = new Map<
  string,
  {
    repositories: readonly string[] | undefined;
    readAt: number;
    pending?: Promise<void>;
  }
>();

/** `https://github.com/org/a.git` and `git@github.com:org/a.git` both read as `org/a`. */
function formatRepositoryName(url: string): string {
  const segments = url
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split(/[/:]/)
    .filter(Boolean);
  const name = segments.at(-1);
  const owner = segments.at(-2);
  return owner && name && !owner.includes('@')
    ? `${owner}/${name}`
    : (name ?? url);
}

async function refreshTemplateRepositories(templateId: string): Promise<void> {
  const known = templateRepositories.get(templateId);
  try {
    const template = await getSandboxEnvironment(templateId);
    templateRepositories.set(templateId, {
      repositories: template?.activeRepositories?.map((repository) =>
        formatRepositoryName(repository.url)
      ),
      readAt: Date.now(),
    });
  } catch (error) {
    logWarn(
      'Failed to read a mission template; keeping its last known repositories',
      {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }
    );
    templateRepositories.set(templateId, {
      repositories: known?.repositories,
      readAt: Date.now(),
    });
  }
}

/**
 * The repositories of the launchable build of each template, as `owner/name`,
 * for the templates already read; the rest are read in the background and
 * appear on a later call. Reading never delays the caller, who omits a
 * template that is still unknown.
 */
export function getCachedMissionTemplateRepositories(
  templateIds: readonly string[]
): ReadonlyMap<string, readonly string[]> {
  const now = Date.now();
  const result = new Map<string, readonly string[]>();
  for (const templateId of new Set(templateIds)) {
    const entry = templateRepositories.get(templateId);
    if (entry?.repositories) {
      result.set(templateId, entry.repositories);
    }
    if (
      !entry?.pending &&
      (!entry || now - entry.readAt >= TEMPLATE_REPOSITORIES_TTL_MS)
    ) {
      const pending = refreshTemplateRepositories(templateId).finally(() => {
        const current = templateRepositories.get(templateId);
        if (current?.pending === pending) {
          current.pending = undefined;
        }
      });
      templateRepositories.set(templateId, {
        repositories: entry?.repositories,
        readAt: entry?.readAt ?? 0,
        pending,
      });
    }
  }
  return result;
}
