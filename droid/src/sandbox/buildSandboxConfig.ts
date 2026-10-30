/**
 * Helper to build a resolved SandboxConfig from SandboxSettings.
 * Resolves ~/-prefixed and other path prefixes to absolute paths.
 */

import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { resolveFilesystemPaths } from '@factory/runtime/settings';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import type { SandboxConfig } from '@/sandbox/types';

import type { SandboxSettings } from '@factory/common/settings';

export function buildSandboxConfig(settings: SandboxSettings): SandboxConfig {
  const resolvedFilesystem = resolveFilesystemPaths(
    settings.filesystem,
    getAgentWorkingDirectory()
  );

  // The spec save directory is intentionally NOT added to the global
  // allow-write list: doing so would let a user-level `general.specSaveDir`
  // widen an org/folder allow-write ceiling and grant every write-capable
  // tool access to that path. ExitSpecMode enforces (and prompts for) its own
  // spec write target in its executor, keeping the exception local to it.
  const allowWrite = [...(resolvedFilesystem?.allowWrite ?? [])];

  return {
    enabled: settings.enabled ?? false,
    mode: settings.mode ?? SandboxMode.PerCommand,
    filesystem: {
      allowWrite,
      allowRead: resolvedFilesystem?.allowRead ?? [],
      denyWrite: resolvedFilesystem?.denyWrite ?? [],
      denyRead: resolvedFilesystem?.denyRead ?? [],
    },
    network: {
      allowedDomains: settings.network?.allowedDomains ?? [],
      deniedDomains: settings.network?.deniedDomains ?? [],
      allowUnixSockets: settings.network?.allowUnixSockets ?? [],
      allowAllUnixSockets: settings.network?.allowAllUnixSockets ?? false,
      allowLocalBinding: settings.network?.allowLocalBinding ?? false,
      httpProxyPort: settings.network?.httpProxyPort,
      socksProxyPort: settings.network?.socksProxyPort,
    },
  };
}
