import * as Context from 'effect/Context';

import type {
  AuthProbeService,
  DoctorChecksService,
  DoctorHostService,
  ExecWorkerService,
  FactoryBackendService,
  ManagedLlmAccessService,
  McpProbeService,
  NetworkProbeService,
  SystemProxyService,
  InstallationProbeService,
  CustomModelProbeService,
  UpdatePolicyProbeService,
  BundledBinaryProbeService,
  GitProbeService,
} from '@/entrypoints/doctor/types';

export const InstallationProbe = Context.Service<
  'Doctor/InstallationProbe',
  InstallationProbeService
>('Doctor/InstallationProbe');
export const CustomModelProbe = Context.Service<
  'Doctor/CustomModelProbe',
  CustomModelProbeService
>('Doctor/CustomModelProbe');

export const UpdatePolicyProbe = Context.Service<
  'Doctor/UpdatePolicyProbe',
  UpdatePolicyProbeService
>('Doctor/UpdatePolicyProbe');

export const BundledBinaryProbe = Context.Service<
  'Doctor/BundledBinaryProbe',
  BundledBinaryProbeService
>('Doctor/BundledBinaryProbe');

export const GitProbe = Context.Service<'Doctor/GitProbe', GitProbeService>(
  'Doctor/GitProbe'
);

export const DoctorChecks = Context.Service<
  'Doctor/Checks',
  DoctorChecksService
>('Doctor/Checks');

// The capabilities below are the only way the checks reach the machine, the
// network, and the auth and model globals, so tests provide a layer instead
// of mocking modules.

export const DoctorHost = Context.Service<'Doctor/Host', DoctorHostService>(
  'Doctor/Host'
);

export const NetworkProbe = Context.Service<
  'Doctor/NetworkProbe',
  NetworkProbeService
>('Doctor/NetworkProbe');

export const SystemProxy = Context.Service<
  'Doctor/SystemProxy',
  SystemProxyService
>('Doctor/SystemProxy');

export const AuthProbe = Context.Service<'Doctor/AuthProbe', AuthProbeService>(
  'Doctor/AuthProbe'
);

export const ManagedLlmAccess = Context.Service<
  'Doctor/ManagedLlmAccess',
  ManagedLlmAccessService
>('Doctor/ManagedLlmAccess');

export const FactoryBackend = Context.Service<
  'Doctor/FactoryBackend',
  FactoryBackendService
>('Doctor/FactoryBackend');

export const McpProbe = Context.Service<'Doctor/McpProbe', McpProbeService>(
  'Doctor/McpProbe'
);

export const ExecWorker = Context.Service<
  'Doctor/ExecWorker',
  ExecWorkerService
>('Doctor/ExecWorker');
