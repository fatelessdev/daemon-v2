import { z } from 'zod';

import {
  ExperimentLedgerCaller,
  ExperimentLedgerOperation,
} from '@factory/common/api/v0/experiments';
import { toError } from '@factory/utils/errors';

import {
  concludeExperiment,
  createExperiment,
  resolveExperimentTarget,
  searchExperiments,
  trackExperimentOperation,
} from '@/api/experiments';
import type {
  ExperimentCaller,
  ExperimentRequestResult,
  ExperimentSearchInput,
} from '@/api/types';
import { exitWithCode } from '@/utils/exitWithCode';

import type {
  ConcludeExperimentRequest,
  CreateExperimentRequest,
} from '@factory/common/api/v0/experiments';

// All output below is structured JSON for the Droid agent (the built-in
// experiment-ledger skill reads and reports these fields). The protocol
// strings are deliberately not routed through the CLI i18n layer: machine
// consumers depend on the exact JSON shape, not localized prose.
function printErrorJson(error: Error): void {
  if (error instanceof z.ZodError) {
    process.stderr.write(
      `${JSON.stringify({
        ok: false,
        code: 'invalid_input',
        error: 'Invalid Experiment Ledger command input',
        details: error.issues.map(({ path, message }) => ({ path, message })),
      })}\n`
    );
    return;
  }
  process.stderr.write(
    `${JSON.stringify({
      ok: false,
      code: 'unexpected_error',
      error: error.message,
    })}\n`
  );
}

async function runCommand<T>(
  operation: ExperimentLedgerOperation,
  action: () => Promise<ExperimentRequestResult<T>>
): Promise<void> {
  try {
    const result = await trackExperimentOperation(
      ExperimentLedgerCaller.CliCommand,
      operation,
      action
    );
    const output = result.ok ? process.stdout : process.stderr;
    output.write(`${JSON.stringify(result, null, 2)}\n`);
    await exitWithCode(result.ok ? 0 : 1);
  } catch (error) {
    printErrorJson(toError(error));
    await exitWithCode(1);
  }
}

/** Execute exports FACTORY_SESSION_ID, so a command a session runs is attributed to it. */
function sessionCaller(): ExperimentCaller {
  return {
    sessionId: process.env.FACTORY_SESSION_ID,
    surface: ExperimentLedgerCaller.CliCommand,
  };
}

/**
 * Parses repeated `name=value` flags. Malformed values become NaN so the
 * request schema rejects them with a structured invalid_input error.
 */
export function parseMetricPairs(pairs: string[]): Record<string, number> {
  return Object.fromEntries(
    pairs.map((pair) => {
      const separator = pair.lastIndexOf('=');
      if (separator <= 0) return [pair, Number.NaN];
      const value = pair.slice(separator + 1).trim();
      return [pair.slice(0, separator), value ? Number(value) : Number.NaN];
    })
  );
}

/** CLI flags name the preset by ID; the request records its ID and name. */
type WithTargetPresetId<T> = Omit<T, 'targetPreset'> & {
  targetPresetId?: string | undefined;
};

export async function runCreateExperiment({
  targetDatasets,
  targetPresetId,
  ...options
}: WithTargetPresetId<CreateExperimentRequest>): Promise<void> {
  await runCommand(ExperimentLedgerOperation.Create, async () => {
    const target = await resolveExperimentTarget({
      targetDatasets,
      targetPresetId,
    });
    if (!target.ok) return target;
    return await createExperiment(
      { ...options, ...target.data },
      sessionCaller()
    );
  });
}

export async function runConcludeExperiment({
  targetDatasets,
  targetPresetId,
  ...options
}: WithTargetPresetId<ConcludeExperimentRequest> & {
  experimentId: string;
}): Promise<void> {
  await runCommand(ExperimentLedgerOperation.Conclude, async () => {
    const target = await resolveExperimentTarget({
      targetDatasets,
      targetPresetId,
    });
    if (!target.ok) return target;
    return await concludeExperiment(
      { ...options, ...target.data },
      sessionCaller()
    );
  });
}

export async function runListExperiments(
  options: ExperimentSearchInput = {}
): Promise<void> {
  // The command reads the search endpoint, so it logs under that endpoint's name.
  await runCommand(
    ExperimentLedgerOperation.Search,
    async () => await searchExperiments(options, sessionCaller())
  );
}
