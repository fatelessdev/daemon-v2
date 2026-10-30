import { AskUserTool } from '@/components/tools/implementations/AskUserTool';
import { ConnectAppTool } from '@/components/tools/implementations/ConnectAppTool';
import { createConnectorAppTool } from '@/components/tools/implementations/ConnectorAppTool';
import { ConnectorsTool } from '@/components/tools/implementations/ConnectorsTool';
import { DefaultTool } from '@/components/tools/implementations/DefaultTool';
import { createEvaluationTools } from '@/components/tools/implementations/EvaluationTools';
import { ExecuteTool } from '@/components/tools/implementations/ExecuteTool';
import { ExitSpecModeTool } from '@/components/tools/implementations/ExitSpecModeTool';
import { FetchUrlTool } from '@/components/tools/implementations/FetchUrlTool';
import { GlobTool } from '@/components/tools/implementations/GlobTool';
import { GrepTool } from '@/components/tools/implementations/GrepTool';
import { IdeDiagnosticsTool } from '@/components/tools/implementations/IdeDiagnosticsTool';
import { LSTool } from '@/components/tools/implementations/LSTool';
import { createMissionAgentTools } from '@/components/tools/implementations/MissionAgentTools';
import { ProposeMissionTool } from '@/components/tools/implementations/ProposeMissionTool';
import { ReadTool } from '@/components/tools/implementations/ReadTool';
import { SkillTool } from '@/components/tools/implementations/SkillTool';
import { StartMissionRunTool } from '@/components/tools/implementations/StartMissionRunTool';
import { TaskOutputTool } from '@/components/tools/implementations/TaskOutputTool';
import { TaskStopTool } from '@/components/tools/implementations/TaskStopTool';
import { TaskTool } from '@/components/tools/implementations/TaskTool';
import { TodoWriteTool } from '@/components/tools/implementations/TodoWrite';
import { ToolSearchTool } from '@/components/tools/implementations/ToolSearchTool';
import { WebSearchTool } from '@/components/tools/implementations/WebSearchTool';
import { ToolComponent } from '@/components/tools/registry/types';
import { parseConnectorToolName } from '@/tools/executors/client/connectors/connector-name';

const toolRegistry: Record<string, ToolComponent> = {
  Read: ReadTool,
  LS: LSTool,
  Execute: ExecuteTool,
  Grep: GrepTool,
  Glob: GlobTool,
  ExitSpecMode: ExitSpecModeTool,
  ProposeMission: ProposeMissionTool,
  StartMissionRun: StartMissionRunTool,
  getIdeDiagnostics: IdeDiagnosticsTool,
  TodoWrite: TodoWriteTool,
  WebSearch: WebSearchTool,
  FetchUrl: FetchUrlTool,
  Task: TaskTool,
  Skill: SkillTool,
  AskUser: AskUserTool,
  ProposeWorkstream: AskUserTool,
  TaskOutput: TaskOutputTool,
  TaskStop: TaskStopTool,
  ToolSearch: ToolSearchTool,
  ConnectorSearch: ConnectorsTool,
  ConnectApp: ConnectAppTool,
  ...createEvaluationTools(),
  ...createMissionAgentTools(),
};

export function getToolComponent(toolName: string): ToolComponent {
  const registered = toolRegistry[toolName];
  if (registered) {
    return registered;
  }

  // Connected apps' tools are named by their catalog ("app__capability") rather
  // than registered ahead of time, so their renderer is built per call. MCP
  // names ("server___tool") are rejected by this parser and keep the default
  // rendering.
  if (parseConnectorToolName(toolName)) {
    return createConnectorAppTool(toolName);
  }

  return DefaultTool;
}

// eslint-disable-next-line no-barrel-files/no-barrel-files
export { DefaultTool };
// eslint-disable-next-line no-barrel-files/no-barrel-files
export type { ToolComponent, ToolComponentProps } from './types';
