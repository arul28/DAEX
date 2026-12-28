// Keep the normal runtime boot and teardown free of sync engine imports.
const targets = new WeakMap<object, () => void>();

export function registerWorkspaceDisposal(runtime: object, dispose: () => void) {
  targets.set(runtime, dispose);
}

export function disposeWorkspaceTarget(runtime: object) {
  const dispose = targets.get(runtime);
  targets.delete(runtime);
  dispose?.();
}
