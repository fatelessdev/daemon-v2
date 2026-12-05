import {
  ToolExecutionLocation,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_RESULT_BUDGET_BYTES } from '../../utils/constants';
import {
  EXECUTE_BACKGROUND_LOG_CHECK,
  EXECUTE_BACKGROUND_NO_POLL,
  EXECUTE_CLI_TOOL_ID,
  EXECUTE_QUOTING_AND_ARTIFACTS,
  EXECUTE_REPO_TARGETING,
} from './constants';
import { ExecuteCliRuntimeShell } from './enums';
import {
  executeCliResultSchema,
  executeCliWithBackgroundLlmSchema,
  executeCliWithBackgroundSchema,
} from './schema';

import type { RiskSubject } from '../../types';

const DIRECT_SHELL_STATE = `Execute a shell command. Each call runs in a NEW shell process starting in the session working directory shown by \`% pwd\` in the system reminder. A \`cd\` affects only that call; it does not change the session working directory or later Execute calls. Other shell state, including environment variables, shell functions, and virtual-environment activations, also does not persist between calls. A call containing only setup (a lone cd, export, or source) achieves nothing; chain setup and use in one command, or skip the setup by invoking the environment's executable and absolute paths directly.`;

const BASE_DESCRIPTION = `${DIRECT_SHELL_STATE}\n\n${EXECUTE_REPO_TARGETING}\n\n${EXECUTE_QUOTING_AND_ARTIFACTS}`;

/**
 * The Read-over-shell rule, placed where the model decides to use the shell.
 * A Script batches Reads in one program rather than in one response.
 */
export function readToolGuidance({
  forScript = false,
}: { forScript?: boolean } = {}): string {
  return `Read files with the Read tool rather than cat, head, tail, sed, or nl: Read takes offset and limit for line ranges, and several Read calls can go in one ${forScript ? 'Script' : 'response'}.`;
}

function backgroundProcessGuidance(
  enableBackgroundCompletionWake: boolean
): string {
  const prefix = `Command output shares a ${MODEL_RESULT_BUDGET_BYTES / 1024} KiB result budget with status and hints; when cut, it keeps its head and tail, and a notice names the bytes cut and the terminal log holding the whole output. Commands are killed at the timeout; raise the timeout parameter for long builds and test suites. Commands that never exit on their own (dev servers, watch modes, log followers like tail -f) must not run in the foreground; start them with fireAndForget=true, which returns a PID and log path immediately.`;

  return enableBackgroundCompletionWake
    ? `${prefix} The result is injected as a follow-up when the job finishes. ${EXECUTE_BACKGROUND_NO_POLL}`
    : `${prefix} ${EXECUTE_BACKGROUND_LOG_CHECK}`;
}

export function gitGuidance(
  includeCoAuthoredByDroid: boolean,
  { pushIsMedium = false }: { pushIsMedium?: boolean } = {}
): string {
  const coAuthorSentence = includeCoAuthoredByDroid
    ? ' Include `Co-authored-by: factory-droid[bot] <138933559+factory-droid[bot]@users.noreply.github.com>` in commit messages.'
    : '';
  return `Git: never ${pushIsMedium ? '' : 'push or '}rewrite published history unless the user asks. Never change or override the configured Git author/committer identity, including via git config, command-scoped -c user.*, or GIT_AUTHOR_*/GIT_COMMITTER_* environment variables. Use the identity already configured by the environment. If Git reports a missing author identity, stop and report an environment configuration failure. Before committing or pushing, review the staged diff and status for unintended changes. Avoid interactive flags (-i) and hook bypasses (--no-verify). Match the style of recent commit messages.${coAuthorSentence} Pass multi-line commit messages through a safe quoting mechanism (on POSIX, a quoted heredoc) rather than embedding raw newlines. If a pre-commit hook modifies files, amend the commit once to include them. When creating a pull request, describe everything the branch adds relative to the base (not just the latest commit) and target the repository's default branch unless told otherwise. GitHub pull requests can embed images and videos: with GitHub CLI 2.99 or newer, pass \`--attach <file>\` to \`gh pr create\` or \`gh pr edit\` (older versions fail with \`unknown flag: --attach\`). The upload needs write access to the repository, and GitHub's upload endpoint refuses tokens from many GitHub Apps, which can include a cloud session's token. \`gh\` reports a refused token and missing access the same way, as \`attaching files requires write access to the repository\` (\`unsupported authentication type\` before GitHub CLI 2.103.2), so run \`gh auth status\` to see which credential is active, and whether \`GH_TOKEN\` supplies it, before naming a cause. If an upload fails, do not say GitHub lacks attachments: name the likely cause, and offer that the user drag the file into the pull request in GitHub's web UI, or that you commit the file to the branch and link it. On a shared or cloud machine, do not sign \`gh\` in with the user's personal account to work around it.`;
}

const POWERSHELL_FILTERING_GUIDANCE =
  'When filtering output, capture $LASTEXITCODE before the pipeline and exit with it afterward.';

/**
 * Shell notes for one runtime. A Script program filters `output` in
 * JavaScript and its Execute declaration forbids shell-side filtering, so
 * `forScript` drops the sentences about preserving a pipeline's exit code.
 */
export function runtimeGuidance(
  runtimeShell: ExecuteCliRuntimeShell,
  { forScript = false }: { forScript?: boolean } = {}
): string {
  const filtering = (sentence: string) => (forScript ? '' : ` ${sentence}`);
  switch (runtimeShell) {
    case ExecuteCliRuntimeShell.PowerShell5:
      return `Commands run in Windows PowerShell 5.1, not Bash. Use PowerShell syntax; && and || are unsupported, so chain with ";" (.venv\\Scripts\\Activate.ps1; pytest) and branch on failures with if ($LASTEXITCODE -ne 0) { <fallback> }. Bare curl is an alias of Invoke-WebRequest with different parameters; call curl.exe for real curl. Single-quote unusual paths and pass -LiteralPath for names containing [ ]. If python resolves to the Microsoft Store stub, use the py launcher. Avoid nested powershell.exe -Command wrappers.${filtering(POWERSHELL_FILTERING_GUIDANCE)}`;
    case ExecuteCliRuntimeShell.PowerShell7:
      return `Commands run in PowerShell 7, not Bash. Use PowerShell syntax (.venv\\Scripts\\Activate.ps1; pytest); && and || work as chain operators. Bare curl is an alias of Invoke-WebRequest with different parameters; call curl.exe for real curl. Single-quote unusual paths and pass -LiteralPath for names containing [ ]. If python resolves to the Microsoft Store stub, use the py launcher. Avoid nested pwsh -Command wrappers.${filtering(POWERSHELL_FILTERING_GUIDANCE)}`;
    case ExecuteCliRuntimeShell.WslBash:
      return `Commands run in a POSIX shell inside WSL (source .venv/bin/activate && pytest). Keep dependencies and build artifacts on Linux paths under /home; use /mnt/c only when the user supplied a Windows path or the task requires one, because it crosses the VM boundary, is far slower, and Windows file locks there can break installs. Windows-edited scripts may carry CRLF line endings (symptom: "$'\\r': command not found"); fix with dos2unix. Interop with the Windows side via cmd.exe /c or powershell.exe -Command (environment does not cross the boundary) and translate paths with wslpath -w / -u. A heredoc replaces piped stdin, so a program supplied by heredoc cannot also read piped input; pass the program as an argument (python3 -c, node -e) or a script file.${filtering('Use set -o pipefail when filtering command output.')}`;
    case ExecuteCliRuntimeShell.Posix:
    case ExecuteCliRuntimeShell.Unknown:
    default:
      return `Commands run in a POSIX shell (source .venv/bin/activate && pytest). Avoid unnecessary nested bash -lc, zsh -lc, or sh -c wrappers. A heredoc replaces piped stdin, so a program supplied by heredoc cannot also read piped input; pass the program as an argument (python3 -c, node -e) or a script file.${filtering('Use set -o pipefail when filtering command output so upstream failures are preserved.')}`;
  }
}

export function getExecuteCliDescription({
  includeCoAuthoredByDroid,
  runtimeShell = ExecuteCliRuntimeShell.Unknown,
  enableBackgroundCompletionWake = false,
  pushIsMedium = false,
}: {
  includeCoAuthoredByDroid: boolean;
  runtimeShell?: ExecuteCliRuntimeShell;
  enableBackgroundCompletionWake?: boolean;
  pushIsMedium?: boolean;
}): string {
  return `${BASE_DESCRIPTION}\n\n${backgroundProcessGuidance(enableBackgroundCompletionWake)}\n\n${runtimeGuidance(runtimeShell)}\n\n${gitGuidance(includeCoAuthoredByDroid, { pushIsMedium })}\n\n${readToolGuidance()}`;
}

const BASH_DESCRIPTION = getExecuteCliDescription({
  includeCoAuthoredByDroid: false,
});

/**
 * Extract the shell command payload used for independent risk classification.
 * Returns undefined when Execute input has no non-empty command.
 */
export function executeCommandRiskSubject(
  input: Record<string, unknown>
): RiskSubject | undefined {
  const command = typeof input.command === 'string' ? input.command : '';
  return command.trim()
    ? {
        type: 'shell command',
        payload: command,
      }
    : undefined;
}

export const executeCliTool = createTool({
  id: EXECUTE_CLI_TOOL_ID,
  llmId: TOOL_LLM_ID_EXECUTE,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Execute',
  description: BASH_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: executeCliWithBackgroundSchema,
  llmInputSchema: executeCliWithBackgroundLlmSchema,
  outputSchemas: {
    result: executeCliResultSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Process],
  riskSubject: executeCommandRiskSubject,
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});
