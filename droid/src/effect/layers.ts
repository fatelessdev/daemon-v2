import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as PlatformError from 'effect/PlatformError';
import * as Sink from 'effect/Sink';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';

import { ConfigDiagnostics } from '@/effect/services';

function writeSink(stream: NodeJS.WriteStream) {
  return Sink.forEach((chunk: string | Uint8Array) =>
    Effect.sync(() => {
      stream.write(chunk);
    })
  );
}

// The effect package ships no Node Stdio layer. console.* goes to the console
// log file (utils/patch-console), so command output must write to the process
// streams directly. The sinks never end the process streams, so endOnDone has
// no effect.
export const StdioLive = Layer.succeed(
  Stdio.Stdio,
  Stdio.make({
    args: Effect.sync(() => process.argv.slice(2)),
    stdinIsTerminal: Effect.sync(() => process.stdin.isTTY === true),
    stdoutIsTerminal: Effect.sync(() => process.stdout.isTTY === true),
    stdout: () => writeSink(process.stdout),
    stderr: () => writeSink(process.stderr),
    // Lazy: reading process.stdin creates its handle, which can keep the
    // process alive after a command that never reads input.
    stdin: Stream.suspend(() =>
      Stream.fromAsyncIterable<Uint8Array, PlatformError.PlatformError>(
        process.stdin,
        (cause) =>
          PlatformError.systemError({
            _tag: 'Unknown',
            module: 'Stdio',
            method: 'stdin',
            cause,
          })
      )
    ),
  })
);

// Lazy: the collector loads the settings stack, which only some commands need.
export const ConfigDiagnosticsLive = Layer.succeed(
  ConfigDiagnostics,
  ConfigDiagnostics.of({
    collect: Effect.promise(async () => {
      const { collectDiagnostics } =
        await import('@/services/diagnostics/DiagnosticsCollector');
      return collectDiagnostics();
    }),
  })
);
