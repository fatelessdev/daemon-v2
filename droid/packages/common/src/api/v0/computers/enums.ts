export {
  ComputerProviderType,
  ComputerStatus,
  ComputerRestartMode,
  ComputerProviderStatus,
  SnapshotKind,
  ComputerScmCredentialStatus,
  ComputerScmAuthentication,
  ComputerScmCredentialMode,
  ComputerScmCredentialReadiness,
  ProvisioningStepStatus,
  ComputerSource,
  ProvisioningStepId,
} from '@factory/droid-sdk-core/computers';

/**
 * Managed provider family offered for new computers. Every OpenCompute
 * generation shares one family; concrete generations use `ComputerProviderType`.
 */
export enum AvailableComputerProvider {
  E2B = 'e2b',
  OpenCompute = 'opencompute',
}
