import { Command, InvalidArgumentError, Option } from 'commander';

import { CATEGORY_DEFINITIONS } from '@/entrypoints/doctor/constants';
import type { DoctorCategory } from '@/entrypoints/doctor/enums';
import type { DoctorOptions } from '@/entrypoints/doctor/types';

const MAX_TIMEOUT_MS = 2_147_483_647;

export function parseTimeout(value: string): number {
  const timeoutMs = Number(value);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new InvalidArgumentError(
      'Timeout must be a positive integer no greater than 2147483647 milliseconds.'
    );
  }
  return timeoutMs;
}

/** Resolve the complete selector before bootstrap or any diagnostic starts. */
export function parseChecks(
  value: string,
  previous: DoctorCategory[] = []
): DoctorCategory[] {
  const selected = new Set(previous);
  for (const name of value.split(',').map((entry) => entry.trim())) {
    if (name === 'all') {
      for (const definition of CATEGORY_DEFINITIONS)
        selected.add(definition.category);
      continue;
    }
    const definition = CATEGORY_DEFINITIONS.find(
      (entry) => entry.name === name
    );
    if (!definition) {
      throw new InvalidArgumentError(
        'Unknown doctor check. Use --help for the supported check names.'
      );
    }
    selected.add(definition.category);
  }
  return [...selected];
}

export function makeCommand(): Command {
  const command = new Command('doctor')
    .description(
      'Diagnose configuration, connectivity, certificate, proxy, auth, and daemon issues'
    )
    .option('--json', 'Output results as JSON')
    .option(
      '--verbose',
      'Expand all checks with details, fixes, timings, and metadata'
    )
    .option(
      '--timeout <ms>',
      'Per-probe timeout in milliseconds, cleanup included (default: 10000; MCP server: 36000; exec full turn: 60000)',
      parseTimeout
    )
    .option(
      '--checks <names>',
      `Run only these comma-separated checks: ${CATEGORY_DEFINITIONS.map((entry) => entry.name).join(', ')}. Use all to include checks that start servers or cost FSC or provider money`,
      parseChecks
    )
    .addOption(new Option('--all').hideHelp())
    .addHelpText(
      'after',
      '\nBy default, doctor runs every check except inference, custom-models, mcp, and exec.\nMCP checks can start configured servers but call no tools.\nModel checks can use FSC or provider money. Exec also runs normal startup hooks.\nExample: droid doctor --checks config,connectivity,mcp\n'
    );

  // Hidden category aliases include the six pre-existing flags. New aliases
  // and --all share the same cost gates; help presents one primary selector.
  for (const definition of CATEGORY_DEFINITIONS) {
    if (definition.option)
      command.addOption(new Option(`--${definition.name}`).hideHelp());
  }
  return command.action(async (options: DoctorOptions) => {
    // lightweight.ts loads .env when it evaluates, so it must load before
    // run.js and the modules that run.js imports.
    const { runLightweight } =
      await import('@/entrypoints/bootstrap/lightweight');
    const { runDoctor } = await import('./run.js');
    // skipAuth: the auth layers perform unbounded network calls and would
    // hang doctor in exactly the broken-egress scenario it diagnoses.
    // Doctor runs its own time-bounded auth check instead.
    const ok = await runLightweight({ skipAuth: true }, runDoctor(options));
    // Lightweight subcommands report failure through process.exitCode; the
    // router's exit drains the report before the process ends.
    if (!ok) process.exitCode = 1;
  });
}
