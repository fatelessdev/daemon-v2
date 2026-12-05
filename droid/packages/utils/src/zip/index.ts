import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { createZipEngine } from './zipEngine';

import type {
  ZipBuilder,
  ZipBuilderOptions,
  ZipEngine,
  ZipWorkerRequest,
  ZipWorkerResponse,
} from './types';

const NO_WORKER_MESSAGE =
  'The zip worker did not start, so the zip is built on the main thread';

/** A file's bytes in an ArrayBuffer of their own, so they can be transferred. */
function ownedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const { buffer } = bytes;
  return buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === buffer.byteLength
    ? new Uint8Array(buffer)
    : bytes.slice();
}

/**
 * Builds the zip in a module worker, so deflate, CRC-32, and the final Blob
 * stay off the UI thread. Files are sent only once the worker says it is
 * ready, so a worker that never starts detaches no bytes.
 */
export function createZipBuilder({
  onCallingThread = false,
}: ZipBuilderOptions = {}): ZipBuilder {
  let failure: unknown;
  let worker: Worker | undefined;
  // The main-thread engine, used when there is no worker.
  let engine: ZipEngine | undefined;
  let isReady = false;
  let nextId = 0;
  const calls = new Map<
    number,
    { resolve: (zip?: Blob) => void; reject: (error: unknown) => void }
  >();
  let markReady = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = () => {
      isReady = true;
      resolve();
    };
  });

  const fail = (error: unknown) => {
    if (failure !== undefined) return;
    failure = error;
    worker?.terminate();
    engine?.terminate();
    for (const call of calls.values()) call.reject(error);
    calls.clear();
    // Calls still waiting for the worker resume and reject.
    markReady();
  };
  // The fallback exists because there may be no Worker (Node and jsdom, old
  // browsers), or the worker script may fail to load, as when a page from
  // before a web deploy asks for a hashed worker file the deploy no longer
  // serves.
  const useMainThread = () => {
    engine = createZipEngine();
    markReady();
  };
  const workerBroke = (error: unknown) => {
    if (failure !== undefined) return;
    if (isReady) {
      fail(error);
      return;
    }
    worker?.terminate();
    worker = undefined;
    logWarn(NO_WORKER_MESSAGE, { cause: error });
    useMainThread();
  };
  const onMessage = ({ data }: MessageEvent<ZipWorkerResponse>) => {
    if (failure !== undefined) return;
    if (data.type === 'ready') {
      markReady();
      return;
    }
    if (data.type === 'failed') {
      fail(
        new MetaError('The zip worker could not write the zip', {
          errorMessage: data.message,
        })
      );
      return;
    }
    const call = calls.get(data.id);
    calls.delete(data.id);
    switch (data.type) {
      case 'added':
        call?.resolve();
        return;
      case 'finished':
        worker?.terminate();
        call?.resolve(data.zip);
        return;
      default: {
        const unhandled: never = data;
        fail(
          new MetaError('The zip worker sent an unknown reply', {
            errorMessage: String(unhandled),
          })
        );
      }
    }
  };

  if (!onCallingThread && typeof Worker === 'function') {
    try {
      worker = new Worker(new URL('./zipWorker.ts', import.meta.url), {
        type: 'module',
      });
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', (event) => {
        workerBroke(
          new MetaError('The zip worker failed', {
            errorMessage: event.message,
          })
        );
      });
      worker.addEventListener('messageerror', () => {
        workerBroke(new MetaError('A zip worker message could not be read'));
      });
    } catch (error) {
      worker = undefined;
      logWarn(NO_WORKER_MESSAGE, { cause: error });
      useMainThread();
    }
  } else {
    useMainThread();
  }

  const send = async (
    target: Worker,
    request: ZipWorkerRequest,
    transfer: Transferable[] = []
  ) => {
    try {
      target.postMessage(request, transfer);
    } catch (error) {
      fail(error);
      throw error;
    }
    // Replies arrive on a later task, so registering after posting is safe.
    return await new Promise<Blob | undefined>((resolve, reject) => {
      calls.set(request.id, { reject, resolve });
    });
  };
  const onEngine = <T>(main: ZipEngine, work: (zip: ZipEngine) => T): T => {
    try {
      return work(main);
    } catch (error) {
      fail(error);
      throw error;
    }
  };
  // Called right after `await ready`, with no await before the dispatch, so
  // an abort cannot land between this check and the file being sent.
  const current = () => {
    if (failure !== undefined) throw failure;
    return { main: engine, target: worker };
  };

  return {
    addFile: async ({ bytes, compress, path }) => {
      await ready;
      const { main, target } = current();
      if (main !== undefined) {
        onEngine(main, (zip) => zip.add({ bytes, compress, path }));
        return;
      }
      if (target === undefined) throw new MetaError('The zip has no engine');
      const owned = ownedBytes(bytes);
      nextId += 1;
      await send(
        target,
        { type: 'add', id: nextId, path, bytes: owned, compress },
        [owned.buffer]
      );
    },
    finish: async () => {
      await ready;
      const { main, target } = current();
      if (main !== undefined) return onEngine(main, (zip) => zip.finish());
      if (target === undefined) throw new MetaError('The zip has no engine');
      nextId += 1;
      const zip = await send(target, { type: 'finish', id: nextId });
      if (zip === undefined) {
        throw new MetaError('The zip worker finished without a zip');
      }
      return zip;
    },
    abort: () => {
      fail(new MetaError('The zip was stopped before it was finished'));
    },
  };
}
