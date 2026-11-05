/**
 * `droid daemon`'s side of local shared folders: in airgap mode it answers
 * `/api/context` itself, beside `/health` and `/port-proxy`, from
 * `~/.factory/context/context.db`, and tells the processes it starts where
 * (`LOCAL_CONTEXT_API_ORIGIN_ENV`), since space sync runs in each session's
 * own process, not in the daemon.
 */
import { join } from 'node:path';

import { CONTEXT_API_PATH } from '@factory/droid-sdk-core/protocol/context/constants';
import { AIRGAPPED_TOKEN } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { LOCAL_CONTEXT_API_ORIGIN_ENV } from './origin';
import { handleContextRequest } from './routes';
import { ContextStore } from './store';

let store: ContextStore | undefined;

function openStore(): ContextStore {
  store ??= new ContextStore(join(getFactoryHome(), getFactoryDirName(), 'context', 'context.db'));
  return store;
}

/** The answer to a Context API request, or `undefined` for any other path. */
export function answerLocalContextRequest(request: Request, url: URL): Promise<Response | undefined> | undefined {
  if (url.pathname !== CONTEXT_API_PATH && !url.pathname.startsWith(`${CONTEXT_API_PATH}/`)) {
    return undefined;
  }
  return handleContextRequest(request, openStore(), AIRGAPPED_TOKEN);
}

/** Lets the sessions this daemon starts find its Context API. */
export function advertiseLocalContextApi(host: string | undefined, port: number): void {
  const reachable = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  process.env[LOCAL_CONTEXT_API_ORIGIN_ENV] = `http://${reachable}:${port}`;
}
