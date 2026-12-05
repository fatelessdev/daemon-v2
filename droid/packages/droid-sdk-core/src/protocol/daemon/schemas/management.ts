/**
 * Daemon management schemas.
 * These cover daemon lifecycle operations (updates, restarts, etc.)
 * that are not tied to specific droid sessions or settings.
 */
import z from 'zod';

import { DiskBand } from '../../../computers/enums';
import { DiskReportSchema } from '../../../computers/schemas';
import {
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
  readableListSchema,
} from '../../shared';
import { DaemonManagementMethod } from './enums';

// Trigger update schemas
const DaemonTriggerUpdateRequestParamsSchema = z.object({});

export const DaemonTriggerUpdateRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonManagementMethod.TRIGGER_UPDATE),
    params: DaemonTriggerUpdateRequestParamsSchema,
  }
);

export const DaemonTriggerUpdateResultSchema = z.object({
  triggered: z.boolean(),
  message: z.string().optional(),
});

export const DaemonTriggerUpdateResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonTriggerUpdateResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Install SSH key schemas
const DaemonInstallSshKeyRequestParamsSchema = z.object({
  publicKey: z.string().min(1),
});

export const DaemonInstallSshKeyRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonManagementMethod.INSTALL_SSH_KEY),
    params: DaemonInstallSshKeyRequestParamsSchema,
  }
);

export const DaemonInstallSshKeyResultSchema = z.object({
  installed: z.boolean(),
});

// Disk pressure schemas
const DaemonDiskPressureRequestParamsSchema = z.object({});

export const DaemonDiskPressureRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonManagementMethod.DISK_PRESSURE),
  params: DaemonDiskPressureRequestParamsSchema,
});

/** A local footprint estimate. Paths belong in local state, daemon clients, or consent-governed session content, never host metadata or telemetry. */
export const DaemonDiskTopConsumerSchema = z.object({
  path: z.string(),
  bytes: z.number(),
});

export const DaemonDiskPressureResultSchema = z.object({
  /**
   * Absent until the daemon has sampled its disk, or once the last sample
   * expired. A newer daemon's band this client does not know reads as no
   * band: the disk state is unknown, never ok.
   */
  report: DiskReportSchema.extend({
    band: z.nativeEnum(DiskBand).optional().catch(undefined),
  }).optional(),
  /** Absent outside low/full, before the inventory finishes, or when it could not run. */
  topConsumers: z.array(DaemonDiskTopConsumerSchema).optional(),
});

// Reclaim disk schemas
const DaemonReclaimDiskRequestParamsSchema = z.object({});

export const DaemonReclaimDiskRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonManagementMethod.RECLAIM_DISK),
  params: DaemonReclaimDiskRequestParamsSchema,
});

export const DaemonReclaimDiskResultSchema = z.object({
  bytesFreed: z.number(),
});

// Re-verify shared session schemas
const DaemonReverifySharedSessionRequestParamsSchema = z.object({
  sessionId: z.string().min(1),
});

export const DaemonReverifySharedSessionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonManagementMethod.REVERIFY_SHARED_SESSION),
    params: DaemonReverifySharedSessionRequestParamsSchema,
  });

export const DaemonReverifySharedSessionResultSchema = z.object({
  /** Member connections of the session whose re-verification was started. */
  connections: z.number(),
});

export const DaemonReverifySharedSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonReverifySharedSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Listening ports schemas
const DaemonListListeningPortsRequestParamsSchema = z.object({});

export const DaemonListListeningPortsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonManagementMethod.LIST_LISTENING_PORTS),
    params: DaemonListListeningPortsRequestParamsSchema,
  });

export const DaemonListeningPortSchema = z.object({
  port: z.number().int().min(1),
  /**
   * What is listening, named for a person: the program, or the script an
   * interpreter runs. Absent when another user owns the listener.
   */
  processName: z.string().optional(),
});

export const DaemonListListeningPortsResultSchema = z.object({
  /**
   * False when the daemon has no way to list this machine's listeners. The
   * ports are then unknown, not absent, so a client must not read the empty
   * list as "nothing is running".
   */
  supported: z.boolean(),
  /**
   * TCP ports a relay tunnel can reach: listeners on loopback or on every
   * interface. The daemon's own listeners are left out. A listener this
   * client cannot read is skipped rather than failing the list.
   */
  ports: readableListSchema(DaemonListeningPortSchema),
  /**
   * The ports this machine hands to a program that asks for any free one,
   * inclusive. They come and go with test runs and tools, so a client can
   * tell them from a server someone started. Absent when the daemon could
   * not read the range.
   */
  ephemeralPorts: z
    .object({
      first: z.number().int().min(1),
      last: z.number().int().min(1),
    })
    .optional(),
});
