import { Command } from 'commander';

/**
 * Hidden, machine-readable pull-request workflows used by internal droid
 * sessions.
 */
export function makeCommand(): Command {
  const command = new Command('pull-request')
    .description('Run internal pull-request workflows')
    .hook('preAction', async (_command, actionCommand) => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // Keep machine-readable output clean, but do not authenticate local checks.
      await bootstrapLightweight({
        skipAuth:
          actionCommand.name() === 'manifest-validate' ||
          (actionCommand.name() === 'manifest-generate' &&
            actionCommand.opts().dryRun === true),
      });
    });

  command
    .command('manifest-begin')
    .requiredOption('--url <url>', 'Pull request URL')
    .requiredOption('--session-id <sessionId>', 'Generation session ID')
    .option('--base-sha <sha>', 'Expected merge-base SHA')
    .option('--head-sha <sha>', 'Expected head SHA')
    .action(async (options) => {
      const { runManifestBegin } = await import('./run.js');
      await runManifestBegin(options);
    });

  command
    .command('manifest-generate')
    .description(
      'Begin a generation, write the walkthrough with one model call, and submit it; prints status "fallback" with the generation for the agent to finish when it cannot'
    )
    .requiredOption('--url <url>', 'Pull request URL')
    .option('--session-id <sessionId>', 'Generation session ID')
    .option('--base-sha <sha>', 'Expected merge-base SHA')
    .option('--head-sha <sha>', 'Expected head SHA')
    .option(
      '-m, --model <model>',
      'Model for the walkthrough calls (default: code-walkthrough)'
    )
    .option(
      '--dry-run',
      'Generate and validate locally for --base-sha and --head-sha without the server'
    )
    .option(
      '--previous-manifest <file>',
      'With --dry-run, a previous manifest to update'
    )
    .option(
      '--output <file>',
      'With --dry-run, write the manifest to this file'
    )
    .option(
      '--artifacts-dir <dir>',
      'Keep the pack, prompts, and model answers in this directory'
    )
    .action(async (options) => {
      const { runManifestGenerate } = await import('./generate/run.js');
      await runManifestGenerate(options);
    });

  command
    .command('walkthrough')
    .description(
      'Generate or update the walkthrough of a pull request from its checkout and submit it, handing it to an agent when one model call cannot write it; exits nonzero unless a walkthrough was submitted'
    )
    .requiredOption('--url <url>', 'Pull request URL')
    .option(
      '-m, --model <model>',
      "Model that writes the walkthrough, in the model call and in the agent (default: code-walkthrough, or code-walkthrough-cheap for lower cost); the organization's default model when the organization does not allow it"
    )
    .option(
      '-r, --reasoning-effort <effort>',
      "Reasoning effort of the agent; the model call picks its own by the pull request's size"
    )
    .action(async (options) => {
      const { runWalkthrough } = await import('./generate/run.js');
      await runWalkthrough(options);
    });

  command
    .command('manifest-validate')
    .description('Validate manifest JSON from stdin against local Git changes')
    .action(async () => {
      const { runManifestValidate } = await import('./run.js');
      await runManifestValidate();
    });

  command
    .command('manifest-submit')
    .requiredOption('--session-id <sessionId>', 'Generation session ID')
    .requiredOption(
      '--lease-id <leaseId>',
      'Generation ID that manifest-begin returned'
    )
    .action(async (options) => {
      const { runManifestSubmit } = await import('./run.js');
      await runManifestSubmit(options);
    });

  command
    .command('manifest-read')
    .description(
      "Print a pull request's walkthrough as its review page shows it"
    )
    .requiredOption('--url <url>', 'Pull request URL')
    .option('--layer <number>', 'Layer number as the review page shows it')
    .action(async (options) => {
      const { runManifestRead } = await import('./run.js');
      await runManifestRead(options);
    });

  return command;
}
