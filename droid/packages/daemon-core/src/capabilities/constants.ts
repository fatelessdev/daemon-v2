import { DaemonDroidMethod } from '@factory/droid-sdk-core/protocol/daemon';

export const DROID_METHOD_SET = new Set<string>(
  Object.values(DaemonDroidMethod)
);
