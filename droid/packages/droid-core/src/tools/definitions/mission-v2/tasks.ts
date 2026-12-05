import {
  ToolExecutionLocation,
  TOOL_LLM_ID_CREATE_TASK,
  TOOL_LLM_ID_DELETE_TASK,
  TOOL_LLM_ID_LIST_TASKS,
  TOOL_LLM_ID_READ_TASK,
  TOOL_LLM_ID_UPDATE_TASK,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  CreateTaskBaseInputSchema,
  CreateTaskInputSchema,
  DeleteTaskInputSchema,
  DeleteTaskResultSchema,
  ListTasksInputSchema,
  ListTasksResultSchema,
  ReadTaskInputSchema,
  TaskResultSchema,
  UpdateTaskBaseInputSchema,
  UpdateTaskInputSchema,
} from './schema';

const TASK_TOOL_SHARED = {
  uiGroupId: ToolUIGroupId.Planning,
  executionLocation: ToolExecutionLocation.Client,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
} as const;

export const createTaskTool = createTool({
  ...TASK_TOOL_SHARED,
  id: 'create-task',
  llmId: TOOL_LLM_ID_CREATE_TASK,
  displayName: 'Create Task',
  description: `Create a task in this workstream: a record of one piece of work, kept at \`tasks/<id>/task.json\` in the workstream's Shared File Space where every participant and the user can see it.

Give a short \`title\`. Optionally set \`notes\`, the starting \`status\` (todo by default), a \`stage\` and \`fields\` when the workstream tracks the steps and facts of its work, and \`links\`: the agents working on it, its pull requests, files about it in the Shared File Space, and other pages, such as the issue, Sentry error or Slack thread that prompted it. It returns the task, including its id; pass that id to ReadTask, UpdateTask and DeleteTask, and to agents you hand the task to. Put longer plans as files next to it in \`tasks/<id>/\`.`,
  inputSchema: CreateTaskInputSchema,
  // The catalog advertises experiment links only while the Workstreams
  // Autoresearch flag is on.
  llmInputSchema: CreateTaskBaseInputSchema,
  outputSchemas: { result: TaskResultSchema },
});

export const readTaskTool = createTool({
  ...TASK_TOOL_SHARED,
  id: 'read-task',
  llmId: TOOL_LLM_ID_READ_TASK,
  displayName: 'Read Task',
  description: `Read a workstream task by id, as currently stored in the Shared File Space. Other participants and the user may have changed it since you last looked. Use ListTasks to find a task's id.`,
  inputSchema: ReadTaskInputSchema,
  outputSchemas: { result: TaskResultSchema },
});

export const listTasksTool = createTool({
  ...TASK_TOOL_SHARED,
  id: 'list-tasks',
  llmId: TOOL_LLM_ID_LIST_TASKS,
  displayName: 'List Tasks',
  description: `List this workstream's tasks as currently stored in the Shared File Space, oldest first, optionally only those in the given \`statuses\`. Use it to find a task's id, to see what is still open, or to check what other participants and the user have changed. Task files that cannot be read as tasks are reported under \`unreadable\` with the reason, rather than failing the list.`,
  inputSchema: ListTasksInputSchema,
  outputSchemas: { result: ListTasksResultSchema },
});

const updateTaskDescription = (
  linkKeys: string
) => `Change a workstream task by id. Set \`title\`, \`notes\`, \`status\`, \`stage\` or \`fields\`, and add or remove links; anything you omit stays as it is. Changes apply to the latest stored task, so they never undo another participant's update, except that \`notes\` replaces the notes whole: read the task first and keep what others wrote.

Set status to in_review whenever the task is waiting on the user: a question they must answer, a spec or plan they must approve, or a pull request waiting on their review or merge. Set it back to in_progress once work resumes, to done once the work has landed, and to canceled when it is abandoned. A link is matched by its ${linkKeys}, whatever its label: adding one already on the task changes nothing, so to change a label, remove the link and add it again in the same call. It returns the updated task.`;

/** UpdateTask's description while the Workstreams Autoresearch flag is on. */
export const UPDATE_TASK_EXPERIMENT_DESCRIPTION = updateTaskDescription(
  'session id, pull request URL, document path, URL or experiment path'
);

export const updateTaskTool = createTool({
  ...TASK_TOOL_SHARED,
  id: 'update-task',
  llmId: TOOL_LLM_ID_UPDATE_TASK,
  displayName: 'Update Task',
  description: updateTaskDescription(
    'session id, pull request URL, document path or URL'
  ),
  inputSchema: UpdateTaskInputSchema,
  // The catalog advertises experiment links only while the Workstreams
  // Autoresearch flag is on.
  llmInputSchema: UpdateTaskBaseInputSchema,
  outputSchemas: { result: TaskResultSchema },
});

export const deleteTaskTool = createTool({
  ...TASK_TOOL_SHARED,
  id: 'delete-task',
  llmId: TOOL_LLM_ID_DELETE_TASK,
  displayName: 'Delete Task',
  description: `Delete a workstream task by id, with every file in its \`tasks/<id>/\` folder. Use it for a task created by mistake or a duplicate; mark finished or abandoned work done or canceled with UpdateTask instead, so the record stays.`,
  inputSchema: DeleteTaskInputSchema,
  outputSchemas: { result: DeleteTaskResultSchema },
});
