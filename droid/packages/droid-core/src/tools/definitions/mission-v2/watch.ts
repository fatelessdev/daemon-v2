import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { WORK_TOOL_SHARED } from './constants';
import { WatchInputSchema, WatchResultSchema } from './schema';

export const watchTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'watch',
  llmId: DROID_TOOL_NAMES.Watch,
  displayName: 'Watch',
  description: `Watch one of the user's sessions, workstreams or workstream agents by session id, as ListSessions lists it. While it is watched, you get a note headed [Update from "<title>"] when it finishes a turn or starts waiting on a permission prompt or question, with what changed and its last message. A note reports the session's latest change: when it changes again before the note reaches you, you hear only the newer change. Notes that arrive while you are busy come together as one message when your turn ends. Watching never changes the session.

Work you start with StartSession or StartWorkstream is watched unless you pass \`watch: false\` or its result says the watch failed. Watch other work whose outcome the user is waiting on, such as work they asked you to follow. For a one-off question about where something stands, use ViewSession instead.`,
  inputSchema: WatchInputSchema,
  outputSchemas: { result: WatchResultSchema },
});
export const unwatchTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'unwatch',
  llmId: DROID_TOOL_NAMES.Unwatch,
  displayName: 'Unwatch',
  description: `Stop watching one of the user's sessions by session id, so its changes no longer send you notes. Unwatch once the work has its final result, is done, merged or abandoned, when the user says to stop following it, or when the user takes it over and drives it directly.`,
  inputSchema: WatchInputSchema,
  outputSchemas: { result: WatchResultSchema },
});
