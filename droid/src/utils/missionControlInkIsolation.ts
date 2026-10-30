import { logWarn } from '@factory/logging';

interface InkNodeLike {
  parentNode?: InkNodeLike;
}

interface InkRootNodeLike extends InkNodeLike {
  staticNode?: InkNodeLike;
  isStaticDirty?: boolean;
  onRender?: () => void;
  onImmediateRender?: () => void;
}

interface InkInstanceLike {
  fullStaticOutput?: string;
  rootNode?: InkRootNodeLike;
}

type InkInstancesMap = WeakMap<object, InkInstanceLike>;

// Mission Control uses the real alternate screen buffer, but Ink's internal
// Static cache is renderer-global. We clear that cache on entry so stale
// static transcript output can't be replayed into Mission Control during
// fullscreen resizes. There is deliberately no restore-on-exit: leaving
// Mission Control always remounts the chat Static tree, which re-emits the
// full transcript and rebuilds the cache to match what is on screen (a
// restored copy would be held alongside the re-emission, corrupting later
// full-screen redraws).
let inkInstancesPromise: Promise<InkInstancesMap | null> | null = null;

const patchedInkInstances = new WeakSet<object>();

async function getInkInstances(): Promise<InkInstancesMap | null> {
  if (!inkInstancesPromise) {
    inkInstancesPromise = import('@/utils/inkInternalInstances')
      .then((module) => module.getInkInternalInstances())
      .catch(() => null);
  }

  return inkInstancesPromise;
}

function isNodeAttachedToRoot(
  node: InkNodeLike,
  rootNode: InkRootNodeLike
): boolean {
  let currentNode: InkNodeLike | undefined = node;

  while (currentNode) {
    if (currentNode === rootNode) {
      return true;
    }

    currentNode = currentNode.parentNode;
  }

  return false;
}

function clearDetachedInkStaticNode(instance: InkInstanceLike): boolean {
  const rootNode = instance.rootNode;
  const staticNode = rootNode?.staticNode;
  if (!rootNode || !staticNode) {
    return false;
  }

  if (isNodeAttachedToRoot(staticNode, rootNode)) {
    return false;
  }

  rootNode.staticNode = undefined;
  rootNode.isStaticDirty = true;

  return true;
}

function wrapInkRenderCallback(
  instance: InkInstanceLike,
  callbackName: 'onRender' | 'onImmediateRender'
): void {
  const rootNode = instance.rootNode;
  const originalCallback = rootNode?.[callbackName];
  if (!rootNode || typeof originalCallback !== 'function') {
    return;
  }

  rootNode[callbackName] = () => {
    clearDetachedInkStaticNode(instance);

    originalCallback();
  };
}

function ensureInkInstancePatched(instance: InkInstanceLike): void {
  const instanceKey = instance as object;
  if (patchedInkInstances.has(instanceKey)) {
    return;
  }

  clearDetachedInkStaticNode(instance);
  wrapInkRenderCallback(instance, 'onRender');
  wrapInkRenderCallback(instance, 'onImmediateRender');
  patchedInkInstances.add(instanceKey);
}

async function getInkInstance(
  stdout: NodeJS.WritableStream
): Promise<InkInstanceLike | null> {
  const instances = await getInkInstances();
  if (!instances) {
    return null;
  }

  const instance = instances.get(stdout);
  if (instance) {
    ensureInkInstancePatched(instance);
  }

  return instance ?? null;
}

/**
 * Installs the detached-Static guard on Ink's renderer. Screens that replace
 * the chat tree without rendering their own <Static> (e.g. the droids view)
 * depend on it: Ink never clears `rootNode.staticNode` when a <Static>
 * unmounts, so the next frame reads the freed yoga node.
 *
 * `stdout` must be the stream Ink renders into, which is not always
 * `process.stdout` (the early input shell hands Ink a bridge stream).
 */
export function preloadMissionControlInkIsolation(
  stdout: NodeJS.WritableStream
): void {
  void getInkInstance(stdout).then((instance) => {
    if (!instance) {
      logWarn(
        '[missionControlInkIsolation] No Ink instance for stdout; detached Static guard not installed'
      );
    }
  });
}

/**
 * Idempotent: safe to call again without leaving isolation first (e.g. the
 * SIGCONT re-entry after a Ctrl+Z suspend while Mission Control was open).
 */
export async function enterMissionControlInkIsolation(
  stdout: NodeJS.WritableStream
): Promise<void> {
  const instance = await getInkInstance(stdout);
  if (!instance) {
    return;
  }

  instance.fullStaticOutput = '';
}
