import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ComputerProvisioningSchema,
  DROID_MANAGED_IMAGE_FILE,
  DROID_PROVISIONING_FILE,
  ManagedImageSchema,
} from '@factory/common/api/v0/computers';
import { parseEnvFileContent } from '@factory/utils/computers/provisioning';

import {
  ProvisionedComputerSchema,
  ProvisionedHostSchema,
} from '@/entrypoints/daemon/schemas';
import type { ManagedProvisioningOptions } from '@/entrypoints/daemon/types';

async function readProvisionedEnvironment(
  manifestPath: string
): Promise<Record<string, string> | undefined> {
  const manifestContent = await readFile(manifestPath, 'utf8');
  const manifest = ComputerProvisioningSchema.parse(
    JSON.parse(manifestContent)
  );
  const host = ProvisionedHostSchema.parse(
    JSON.parse(await readFile(manifest.hostConfigPath, 'utf8'))
  );
  const computer = ProvisionedComputerSchema.parse(
    JSON.parse(await readFile(manifest.computerConfigPath, 'utf8'))
  );
  const environment = parseEnvFileContent(
    await readFile(manifest.environmentPath, 'utf8')
  );
  if (
    host.hostId !== manifest.hostId ||
    computer.hostId !== manifest.hostId ||
    host.computerRegistration.computerId !== manifest.computerId ||
    computer.computerId !== manifest.computerId ||
    host.provisioningId !== manifest.provisioningId ||
    computer.provisioningId !== manifest.provisioningId ||
    environment.FACTORY_PROVISIONING_ID !== manifest.provisioningId ||
    environment.REMOTE_MACHINE_ID !== manifest.computerId ||
    !environment.FACTORY_API_KEY ||
    (await readFile(manifestPath, 'utf8')) !== manifestContent
  ) {
    return undefined;
  }
  return environment;
}

async function waitForFiles(
  options: Required<
    Pick<ManagedProvisioningOptions, 'manifestPath' | 'pollIntervalMs'>
  > &
    Pick<ManagedProvisioningOptions, 'signal'>
): Promise<void> {
  const { manifestPath, pollIntervalMs, signal } = options;
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    let watcher: FSWatcher | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      watcher?.close();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, pollIntervalMs);
    signal?.addEventListener('abort', done, { once: true });
    try {
      watcher = watch(path.dirname(manifestPath), done);
      watcher.once('error', done);
    } catch {
      // Polling is authoritative when the directory or filesystem watch is unavailable.
    }
  });
  signal?.throwIfAborted();
}

/** Waits for consistent managed-image identity before runtime initialization. */
export async function waitForManagedProvisioning({
  markerPath = DROID_MANAGED_IMAGE_FILE,
  manifestPath = DROID_PROVISIONING_FILE,
  signal,
  pollIntervalMs = 1_000,
}: ManagedProvisioningOptions = {}): Promise<
  Record<string, string> | undefined
> {
  let managed = false;
  let waiting = false;
  for (;;) {
    signal?.throwIfAborted();
    try {
      let marker: string;
      try {
        marker = await readFile(markerPath, 'utf8');
        managed = true;
      } catch (error) {
        if (
          !managed &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        )
          return undefined;
        throw error;
      }
      ManagedImageSchema.parse(JSON.parse(marker));
      const environment = await readProvisionedEnvironment(manifestPath);
      signal?.throwIfAborted();
      if (environment) {
        process.stderr.write(
          '[daemon-bootstrap] Provisioning identity ready\n'
        );
        return environment;
      }
    } catch {
      // Missing, malformed and temporarily unreadable state must not terminate s6's service.
      signal?.throwIfAborted();
    }
    if (!waiting) {
      process.stderr.write(
        '[daemon-bootstrap] Waiting for provisioning identity\n'
      );
      waiting = true;
    }
    await waitForFiles({ manifestPath, signal, pollIntervalMs });
  }
}
