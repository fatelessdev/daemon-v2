import { Command, Option } from 'commander';

import {
  parseNonNegativeInt,
  parsePositiveInt,
} from '@/utils/commanderParsers';

export function makeCommand(): Command {
  return new Command('search')
    .alias('find')
    .description(
      'Search across local sessions (messages, documents, tool results)'
    )
    .argument('<query>', 'Query text (case-insensitive substring)')
    .addOption(
      new Option(
        '--kind <kind>',
        'Filter by kind: message_text|document|tool_use|tool_result|all'
      ).default('all')
    )
    .addOption(
      new Option('--limit-sessions <n>', 'Max sessions to return')
        .default(20)
        .argParser(parsePositiveInt)
    )
    .addOption(
      new Option(
        '--limit-hits <n>',
        'Max matches per session (per kind per session without the session index)'
      )
        .default(3)
        .argParser(parsePositiveInt)
    )
    .addOption(
      new Option(
        '--context-chars <n>',
        'Characters of context around the match'
      )
        .default(80)
        .argParser(parseNonNegativeInt)
    )
    .addOption(new Option('--json', 'Output JSON'))
    .addOption(
      new Option('--reindex', 'Bring the session index up to date first')
    )
    .addOption(new Option('--include-archived', 'Include archived sessions'))
    .addOption(
      new Option(
        '--exclude-children',
        'Leave out sessions another session started'
      )
    )
    .addOption(
      new Option('--include-hidden', 'Include sessions with no visible message')
    )
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // The engine is chosen once, by a flag the fetch may still change.
      await bootstrapLightweight({ blockOnFeatureFlags: true });
    })
    .action(async (query, opts) => {
      const { run } = await import('./run.js');
      await run(query, opts);
    });
}
