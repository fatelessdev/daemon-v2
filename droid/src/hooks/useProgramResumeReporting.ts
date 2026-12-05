import { useEffect } from 'react';

import { getRuntimeSettingsPathFromEnv } from '@/environment';
import { getSessionService } from '@/services/SessionService';
import { reportProgramResume } from '@/utils/programResume';

function resumeArgs(sessionId: string): string[] {
  const args = ['--resume', sessionId];
  const settingsPath = getRuntimeSettingsPathFromEnv();
  if (settingsPath) args.push('--settings', settingsPath);
  // Only the launch flag: a session that disabled them restores that itself.
  if (getSessionService().areProcessBuiltinSkillsDisabled()) {
    args.push('--disable-builtin-skills');
  }
  return args;
}

/**
 * Keeps the terminal's resume record on the session the TUI shows. It is
 * reported again when the TUI gets the terminal back from a stop, because
 * what ran meanwhile may have replaced it.
 */
export function useProgramResumeReporting(sessionId: string | null): void {
  useEffect(() => {
    if (!sessionId) return undefined;
    const report = () => reportProgramResume(resumeArgs(sessionId));
    report();
    if (process.platform === 'win32') return undefined;
    process.on('SIGCONT', report);
    return () => {
      process.removeListener('SIGCONT', report);
    };
  }, [sessionId]);
}
