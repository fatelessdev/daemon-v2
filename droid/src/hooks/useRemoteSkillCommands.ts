import { useCallback, useState } from 'react';

import { logWarn } from '@factory/logging';

import type { SlashCommandPresentation } from '@/commands/types';
import {
  getRemoteSkillCommands,
  isLocalNonSkillCommand,
} from '@/components/droids-view/utils';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

/**
 * The slash-menu skills a remote droid's machine lists, for the session last
 * listed; `list` asks that session's machine for them.
 */
export function useRemoteSkillCommands(): {
  listed:
    | { sessionId: string; commands: readonly SlashCommandPresentation[] }
    | undefined;
  list: (sessionId: string) => void;
} {
  const [listed, setListed] = useState<{
    sessionId: string;
    commands: readonly SlashCommandPresentation[];
  }>();
  const list = useCallback((sessionId: string) => {
    void getTuiDaemonAdapter()
      // The slash menu needs names and descriptions, not each SKILL.md body.
      .listSkills(sessionId, { includeContent: false })
      .then(({ skills }) =>
        setListed({
          sessionId,
          commands: getRemoteSkillCommands(skills, isLocalNonSkillCommand),
        })
      )
      .catch((error: unknown) => {
        logWarn('[RemoteSkills] Could not list remote skills', {
          sessionId,
          cause: error,
        });
      });
  }, []);
  return { listed, list };
}
