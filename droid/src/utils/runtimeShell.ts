/**
 * Single source of truth for "what shell is the user actually in?"
 *
 * The Execute tool description and the system reminder both consume this
 * to deliver platform-correct guidance to the model. Adding new runtimes
 * here is the only entry point that needs editing — getExecuteCliDescription
 * and renderShellHint switch on RuntimeShell.kind.
 */

import { ExecuteCliRuntimeShell } from '@factory/droid-core/tools/definitions/cli/enums';
import { logWarn } from '@factory/logging';

import { getWslVariant, isWsl } from '@/utils/isWsl';
import type { RuntimeShell } from '@/utils/types';
import { resolveWindowsPowerShellExecutable } from '@/utils/windowsShell';

let cachedRuntimeShell: RuntimeShell | undefined;

function detectNonWindowsRuntimeShell(): RuntimeShell {
  if (process.platform === 'linux') {
    if (isWsl()) {
      const variant = getWslVariant() ?? 'WSL2';
      const distro = process.env.WSL_DISTRO_NAME || undefined;
      return { kind: ExecuteCliRuntimeShell.WslBash, variant, distro };
    }
    return { kind: ExecuteCliRuntimeShell.Posix };
  }

  if (process.platform === 'darwin') {
    return { kind: ExecuteCliRuntimeShell.Posix };
  }

  return { kind: ExecuteCliRuntimeShell.Unknown };
}

async function detectRuntimeShell(): Promise<RuntimeShell> {
  if (process.platform === 'win32') {
    try {
      const executable = await resolveWindowsPowerShellExecutable();
      if (executable === 'pwsh.exe') {
        return { kind: ExecuteCliRuntimeShell.PowerShell7, executable };
      }
      return { kind: ExecuteCliRuntimeShell.PowerShell5, executable };
    } catch (error) {
      logWarn('[RuntimeShell] PowerShell detection failed', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return { kind: ExecuteCliRuntimeShell.Unknown };
    }
  }

  return detectNonWindowsRuntimeShell();
}

/**
 * Return the detected runtime shell. Cached after first call.
 */
export async function getRuntimeShell(): Promise<RuntimeShell> {
  if (cachedRuntimeShell) {
    return cachedRuntimeShell;
  }
  cachedRuntimeShell = await detectRuntimeShell();
  return cachedRuntimeShell;
}

/**
 * Snapshot for synchronous prompt formatting. Windows callers resolve the shell
 * during catalog/system-info collection; a cold snapshot reports unknown.
 */
export function getCachedRuntimeShell(): RuntimeShell {
  if (cachedRuntimeShell) return cachedRuntimeShell;
  if (process.platform === 'win32') {
    return { kind: ExecuteCliRuntimeShell.Unknown };
  }
  cachedRuntimeShell = detectNonWindowsRuntimeShell();
  return cachedRuntimeShell;
}

/**
 * Test-only helper to reset the runtime shell cache.
 */
export function _resetRuntimeShellCacheForTests(): void {
  cachedRuntimeShell = undefined;
}
