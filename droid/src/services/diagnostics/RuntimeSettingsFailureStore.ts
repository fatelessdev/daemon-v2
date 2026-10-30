import {
  DiagnosticStatus,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { ConfigurationDiagnosticId } from '@/services/diagnostics/enums';

interface RuntimeSettingsFailureState {
  failure: DiagnosticResult | null;
}
const sharedState: RuntimeSettingsFailureState = { failure: null };
const runtimeSettingsFailureStateDescriptor = createAgentServiceDescriptor({
  name: 'RuntimeSettingsFailureState',
  lifecycle: 'agent',
  create: (): RuntimeSettingsFailureState => ({ failure: null }),
});

function getState(): RuntimeSettingsFailureState {
  return (
    getAgentScopedService(runtimeSettingsFailureStateDescriptor) ?? sharedState
  );
}

export function createRuntimeSettingsDiagnosticResult(
  path: string,
  message: string
): DiagnosticResult {
  return {
    id: ConfigurationDiagnosticId.RuntimeSettings,
    category: 'configuration',
    label: path,
    status: DiagnosticStatus.Fail,
    detail: message,
    remediation: 'Fix the runtime settings path or file contents.',
    data: { scope: 'runtime', path },
  };
}

export function setRuntimeSettingsStartupFailure(
  path: string,
  message: string
): void {
  getState().failure = createRuntimeSettingsDiagnosticResult(path, message);
}

export function clearRuntimeSettingsStartupFailure(): void {
  getState().failure = null;
}

export function getRuntimeSettingsStartupFailure(): DiagnosticResult | null {
  return getState().failure;
}
