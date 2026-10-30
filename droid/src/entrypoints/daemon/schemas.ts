import {
  HostConfigSchema,
  LegacyComputerConfigSchema,
} from '@factory/droid-sdk-core/protocol/host';

/** Provisioning bindings are checked before normal host identity repair runs. */
export const ProvisionedHostSchema = HostConfigSchema.required({
  provisioningId: true,
  computerRegistration: true,
});

export const ProvisionedComputerSchema = LegacyComputerConfigSchema.required({
  hostId: true,
  provisioningId: true,
});
