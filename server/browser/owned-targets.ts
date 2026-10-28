type Target = { targetId?: string; browserContextId?: string };
const owners = new WeakMap<object, { contexts: Set<string>; targets: Map<string, string> }>();

export function reserveOwnedContext(client: object, contextId: string): () => void {
  let state = owners.get(client);
  if (!state) {
    state = { contexts: new Set(), targets: new Map() };
    owners.set(client, state);
  }
  state.contexts.add(contextId);
  return () => {
    state.contexts.delete(contextId);
    for (const [target, context] of state.targets) if (context === contextId) state.targets.delete(target);
  };
}

export function isOwnedTarget(client: object, target: Target): boolean {
  const state = owners.get(client);
  if (!state) return false;
  if (target.browserContextId && state.contexts.has(target.browserContextId)) {
    if (target.targetId) state.targets.set(target.targetId, target.browserContextId);
    return true;
  }
  return !!target.targetId && state.targets.has(target.targetId);
}
