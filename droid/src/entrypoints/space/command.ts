import { Command, Option } from 'commander';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';
import {
  markLaunchPath,
  parsePositiveInt,
  parseUuid,
} from '@/utils/commanderParsers';

/**
 * `droid space` exercises the Prem shared-context API (spaces, documents,
 * and append-only session transcripts). Subcommands print JSON on stdout and
 * JSON errors on stderr.
 */
export function makeCommand(): Command {
  const sessionOption = [
    '--session <sessionId>',
    'Agent session attached to the space (defaults to FACTORY_SESSION_ID)',
  ] as const;

  const spaceCmd = new Command('space')
    .description(
      'Explore shared context spaces, documents, and session transcripts'
    )
    .option(
      '--base-url <url>',
      "Context API host (defaults to the organization's Prem host)"
    )
    .helpOption('-h, --help', 'display help for command')
    // Parser failures (missing required options, invalid values) happen
    // before any action runs, so they need the same JSON stderr shape as
    // run.ts. Subcommands copy this configuration when they are created.
    .configureOutput({
      outputError: (message, write) => {
        write(
          `${JSON.stringify({
            ok: false,
            error: message.replace(/^error: /, '').trim(),
            metadata: { reason: 'invalid_input' },
          })}\n`
        );
      },
    });

  // ── Spaces ─────────────────────────────────────────────────────────────

  spaceCmd
    .command('list')
    .description('List accessible spaces')
    .option('--limit <n>', 'Page size (max 100)', parsePositiveInt)
    .option('--cursor <spaceId>', 'Cursor from a previous page')
    .action(async (options, command: Command) => {
      const { runListSpaces } = await import('./run.js');
      await runListSpaces(command.optsWithGlobals());
    });

  spaceCmd
    .command('create')
    .description('Create a space')
    .argument('<name>', 'Space name')
    .requiredOption(
      '--scope <scope>',
      'Sharing scope: organization (everyone in the org) or members (invited members only)'
    )
    .action(async (name: string, _options, command: Command) => {
      const { runCreateSpace } = await import('./run.js');
      await runCreateSpace(name, command.optsWithGlobals());
    });

  spaceCmd
    .command('get')
    .description('Read space metadata')
    .argument('<spaceId>', 'Space ID')
    .action(async (spaceId: string, _options, command: Command) => {
      const { runGetSpace } = await import('./run.js');
      await runGetSpace(spaceId, command.optsWithGlobals());
    });

  // ── Documents ──────────────────────────────────────────────────────────

  const docCmd = spaceCmd
    .command('doc')
    .description('Manage versioned documents in a space');

  docCmd
    .command('list')
    .description('List document metadata (without bodies)')
    .argument('<spaceId>', 'Space ID')
    .option('--limit <n>', 'Page size (max 100)', parsePositiveInt)
    .option('--cursor <path>', 'Cursor from a previous page')
    .action(async (spaceId: string, _options, command: Command) => {
      const { runListDocuments } = await import('./run.js');
      await runListDocuments(spaceId, command.optsWithGlobals());
    });

  docCmd
    .command('get')
    .description(
      'Read a document body and its version together by ID, or by --path; for an image, PDF or ZIP, its metadata and, once this machine has synced the space (droid space sync), the path of its copy of the file'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('[documentId]', 'Document ID')
    .option('--path <path>', 'Read by document path instead of ID')
    .action(
      async (
        spaceId: string,
        documentId: string | undefined,
        _options,
        command: Command
      ) => {
        const { runGetDocument } = await import('./run.js');
        await runGetDocument(spaceId, documentId, command.optsWithGlobals());
      }
    );

  docCmd
    .command('create')
    .description('Create a document from --file or stdin')
    .argument('<spaceId>', 'Space ID')
    .argument('<path>', 'Relative document path, e.g. notes/plan.md')
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read the body from this file instead of stdin'
        )
      )
    )
    .option('--allow-empty', 'Allow an empty body')
    .action(
      async (spaceId: string, path: string, _options, command: Command) => {
        const { runCreateDocument } = await import('./run.js');
        await runCreateDocument(spaceId, path, command.optsWithGlobals());
      }
    );

  docCmd
    .command('update')
    .description('Publish edits, merging non-overlapping concurrent changes')
    .argument('<spaceId>', 'Space ID')
    .argument('<documentId>', 'Document ID')
    .requiredOption(
      '--expected-version <version>',
      'Version whose body you edited'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read the body from this file instead of stdin'
        )
      )
    )
    .option('--allow-empty', 'Allow publishing an empty body')
    .action(
      async (
        spaceId: string,
        documentId: string,
        _options,
        command: Command
      ) => {
        const { runUpdateDocument } = await import('./run.js');
        await runUpdateDocument(spaceId, documentId, command.optsWithGlobals());
      }
    );

  docCmd
    .command('edit')
    .description(
      "Replace text in a document, based on the version in this machine's copy; re-applied if others published first"
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<path>', 'Document path, e.g. notes/plan.md')
    .option('--old <text>', 'Exact text to replace')
    .option('--new <text>', 'Replacement text')
    .addOption(
      markLaunchPath(
        new Option(
          '--old-file <file>',
          'Read the text to replace from this file'
        )
      )
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--new-file <file>',
          'Read the replacement text from this file'
        )
      )
    )
    .option('--replace-all', 'Replace every occurrence instead of exactly one')
    .action(
      async (spaceId: string, path: string, _options, command: Command) => {
        const { runEditDocument } = await import('./sync-run.js');
        await runEditDocument(spaceId, path, command.optsWithGlobals());
      }
    );

  docCmd
    .command('write')
    .description(
      'Create a document; replacing an existing body requires --document-id and --expected-version captured at read time'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<path>', 'Document path, e.g. notes/plan.md')
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read the body, or a PNG, JPEG, GIF, WEBP, PDF or ZIP file, from this file instead of stdin'
        )
      )
    )
    .option('--allow-empty', 'Allow an empty body')
    .option(
      '--document-id <documentId>',
      'Document ID read with the body via doc get --path; omit only to create'
    )
    .option(
      '--expected-version <version>',
      'Version read with the body via doc get --path; omit only to create'
    )
    .action(
      async (spaceId: string, path: string, _options, command: Command) => {
        const { runWriteDocument } = await import('./sync-run.js');
        await runWriteDocument(spaceId, path, command.optsWithGlobals());
      }
    );

  docCmd
    .command('delete')
    .description('Retire a document at its expected version')
    .argument('<spaceId>', 'Space ID')
    .argument('<documentId>', 'Document ID')
    .requiredOption('--expected-version <version>', 'Current document version')
    .action(
      async (
        spaceId: string,
        documentId: string,
        _options,
        command: Command
      ) => {
        const { runDeleteDocument } = await import('./run.js');
        await runDeleteDocument(spaceId, documentId, command.optsWithGlobals());
      }
    );

  // ── Sessions ───────────────────────────────────────────────────────────

  const sessionCmd = spaceCmd
    .command('session')
    .description('Publish and read append-only session transcripts');

  sessionCmd
    .command('list')
    .description('List session metadata (without transcripts)')
    .argument('<spaceId>', 'Space ID')
    .option('--parent <sessionId>', 'Only children of this session, or "root"')
    .option('--limit <n>', 'Page size (max 100)', parsePositiveInt)
    .option('--cursor <sessionId>', 'Cursor from a previous page')
    .action(async (spaceId: string, _options, command: Command) => {
      const { runListSessions } = await import('./run.js');
      await runListSessions(spaceId, command.optsWithGlobals());
    });

  sessionCmd
    .command('get')
    .description('Read session metadata and its last published sequence')
    .argument('<spaceId>', 'Space ID')
    .argument('<sessionId>', 'Session ID')
    .action(
      async (
        spaceId: string,
        sessionId: string,
        _options,
        command: Command
      ) => {
        const { runGetSession } = await import('./run.js');
        await runGetSession(spaceId, sessionId, command.optsWithGlobals());
      }
    );

  sessionCmd
    .command('register')
    .description(
      'Register a session you own (register a parent before its children)'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<sessionId>', 'Session ID')
    .option('--parent <sessionId>', 'Parent session ID')
    .action(
      async (
        spaceId: string,
        sessionId: string,
        _options,
        command: Command
      ) => {
        const { runRegisterSession } = await import('./run.js');
        await runRegisterSession(spaceId, sessionId, command.optsWithGlobals());
      }
    );

  sessionCmd
    .command('append')
    .description('Append one JSONL batch from --file or stdin')
    .argument('<spaceId>', 'Space ID')
    .argument('<sessionId>', 'Session ID')
    .requiredOption(
      '--start-sequence <n>',
      'Sequence of the first record in the batch'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read JSONL from this file instead of stdin'
        )
      )
    )
    .action(
      async (
        spaceId: string,
        sessionId: string,
        _options,
        command: Command
      ) => {
        const { runAppendSession } = await import('./run.js');
        await runAppendSession(spaceId, sessionId, command.optsWithGlobals());
      }
    );

  sessionCmd
    .command('push')
    .description(
      'Publish the unpublished tail of a local JSONL transcript in batches'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<sessionId>', 'Session ID')
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Local JSONL transcript'
        ).makeOptionMandatory()
      )
    )
    .action(
      async (
        spaceId: string,
        sessionId: string,
        _options,
        command: Command
      ) => {
        const { runPushSession } = await import('./run.js');
        await runPushSession(spaceId, sessionId, command.optsWithGlobals());
      }
    );

  sessionCmd
    .command('read')
    .description('Read published records after a sequence')
    .argument('<spaceId>', 'Space ID')
    .argument('<sessionId>', 'Session ID')
    .option('--after <n>', 'Read records after this sequence', '0')
    .option('--limit <n>', 'Records per page (max 100)', parsePositiveInt)
    .option('--max-bytes <n>', 'Bytes per page (max 262144)', parsePositiveInt)
    .option('--all', 'Follow cursors to the end and print raw JSONL')
    .action(
      async (
        spaceId: string,
        sessionId: string,
        _options,
        command: Command
      ) => {
        const { runReadSession } = await import('./run.js');
        await runReadSession(spaceId, sessionId, command.optsWithGlobals());
      }
    );

  // ── Comments ───────────────────────────────────────────────────────────

  // A command made with `new Command` inherits nothing, so it copies the JSON
  // parser-error output its siblings get from `.command()`.
  const commentCmd = new Command('comment')
    .description(
      'Read, reply to, resolve, reopen, edit and delete comments on documents'
    )
    .copyInheritedSettings(spaceCmd);

  commentCmd
    .command('list')
    .description(
      'List open comment threads, Outdated ones marked; agents get XML blocks'
    )
    .argument('<spaceId>', 'Space ID')
    .option('--path <path>', "Only this document's threads")
    .option('--include-resolved', 'Also list resolved threads')
    .option(
      '--limit <n>',
      'Threads per page (default 20, max 100)',
      parsePositiveInt
    )
    .option('--cursor <cursor>', 'Cursor from a previous page')
    .option('--all', 'Every thread, without paging')
    .option('--json', 'Print JSON')
    .action(async (spaceId: string, _options, command: Command) => {
      const { runListComments } = await import('./comment-run.js');
      await runListComments(spaceId, command.optsWithGlobals());
    });

  commentCmd
    .command('get')
    .description('Read one comment thread with every comment')
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .option('--json', 'Print JSON')
    .action(
      async (spaceId: string, threadId: string, _options, command: Command) => {
        const { runGetComment } = await import('./comment-run.js');
        await runGetComment(spaceId, threadId, command.optsWithGlobals());
      }
    );

  commentCmd
    .command('reply')
    .description(
      'Reply to a comment thread from --text, --file or stdin; a reply to a resolved thread reopens it'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .addOption(new Option('--text <text>', 'Reply text').conflicts('file'))
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read the reply from this file instead of stdin'
        )
      )
    )
    .option('--json', 'Print JSON')
    .action(
      async (spaceId: string, threadId: string, _options, command: Command) => {
        const { runReplyComment } = await import('./comment-run.js');
        await runReplyComment(spaceId, threadId, command.optsWithGlobals());
      }
    );

  commentCmd
    .command('edit')
    .description(
      'Replace the text of your own comment from --text, --file or stdin'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .argument('<commentId>', 'Comment ID, as list --json prints it', parseUuid)
    .addOption(new Option('--text <text>', 'New text').conflicts('file'))
    .addOption(
      markLaunchPath(
        new Option(
          '--file <file>',
          'Read the new text from this file instead of stdin'
        )
      )
    )
    .option('--json', 'Print JSON')
    .action(
      async (
        spaceId: string,
        threadId: string,
        commentId: string,
        _options,
        command: Command
      ) => {
        const { runEditComment } = await import('./comment-run.js');
        await runEditComment(
          spaceId,
          { threadId, commentId },
          command.optsWithGlobals()
        );
      }
    );

  commentCmd
    .command('delete')
    .description(
      'Delete your own comment; deleting one already deleted changes nothing'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .argument('<commentId>', 'Comment ID, as list --json prints it', parseUuid)
    .option('--json', 'Print JSON')
    .action(
      async (
        spaceId: string,
        threadId: string,
        commentId: string,
        _options,
        command: Command
      ) => {
        const { runDeleteComment } = await import('./comment-run.js');
        await runDeleteComment(
          spaceId,
          { threadId, commentId },
          command.optsWithGlobals()
        );
      }
    );

  commentCmd
    .command('resolve')
    .description(
      'Resolve a comment thread; resolving one already resolved changes nothing'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .option('--json', 'Print JSON')
    .action(
      async (spaceId: string, threadId: string, _options, command: Command) => {
        const { runSetThreadResolved } = await import('./comment-run.js');
        await runSetThreadResolved(
          spaceId,
          threadId,
          true,
          command.optsWithGlobals()
        );
      }
    );

  commentCmd
    .command('reopen')
    .description(
      'Reopen a resolved comment thread; reopening one already open changes nothing'
    )
    .argument('<spaceId>', 'Space ID')
    .argument('<threadId>', 'Thread ID, as list prints it', parseUuid)
    .option('--json', 'Print JSON')
    .action(
      async (spaceId: string, threadId: string, _options, command: Command) => {
        const { runSetThreadResolved } = await import('./comment-run.js');
        await runSetThreadResolved(
          spaceId,
          threadId,
          false,
          command.optsWithGlobals()
        );
      }
    );

  spaceCmd.addCommand(commentCmd, { hidden: true });

  // ── Local copy ─────────────────────────────────────────────────────────

  spaceCmd
    .command('attach')
    .description(
      "Attach a space to the session and refresh this machine's read-only copy of its docs and transcripts"
    )
    .argument('<spaceId>', 'Space ID')
    .option(...sessionOption)
    .option(
      '--publish-transcript',
      "Publish the session's transcript to the space while it stays attached"
    )
    .action(async (spaceId: string, _options, command: Command) => {
      const { runAttachSpace } = await import('./sync-run.js');
      await runAttachSpace(spaceId, command.optsWithGlobals());
    });

  spaceCmd
    .command('detach')
    .description('Detach a space from the session')
    .argument('<spaceId>', 'Space ID')
    .option(...sessionOption)
    .action(async (spaceId: string, _options, command: Command) => {
      const { runDetachSpace } = await import('./sync-run.js');
      await runDetachSpace(spaceId, command.optsWithGlobals());
    });

  spaceCmd
    .command('sync')
    .description(
      "Publish this machine's attached transcripts and refresh its read-only copy of a space"
    )
    .argument('<spaceId>', 'Space ID')
    .option('--watch', 'Keep syncing every 15 seconds')
    .action(async (spaceId: string, _options, command: Command) => {
      const { runSyncSpace } = await import('./sync-run.js');
      await runSyncSpace(spaceId, command.optsWithGlobals());
    });

  spaceCmd
    .command('status')
    .description('Show the spaces attached to the session and their copies')
    .option(...sessionOption)
    .action(async (_options, command: Command) => {
      const { runSpaceStatus } = await import('./sync-run.js');
      await runSpaceStatus(command.optsWithGlobals());
    });

  return spaceCmd;
}

/** Registers `droid space` behind the Missions 2.0 flag. */
export function registerCommand(program: Command): void {
  addFlagGatedCommand(program, makeCommand(), (flags) => flags.MissionsV2);
}
