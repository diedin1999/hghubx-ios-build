/** Synchronous stop for the serial preview queue; React also subscribes to the next recovery target. */
export const DIRECTORY = Symbol("category-directory");
type Target = string | typeof DIRECTORY;
type Block = { target: Target; message: string; verification: boolean; busy: boolean };

export function createPreviewVerificationGate() {
  // The directory and a shelf can both be in flight. Keep their order and never resolve one from the other's result.
  const blocked = new Map<Target, Block>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  return {
    first: (): Block | null => blocked.values().next().value ?? null,
    has: (target: Target) => blocked.has(target),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    retrying(target: Target) {
      const block = blocked.get(target);
      if (block) {
        blocked.set(target, { ...block, busy: true });
        notify();
      }
    },
    failed(target: Target, verification: boolean, message: string) {
      if (!verification && !blocked.has(target)) return;
      blocked.set(target, { target, verification, message, busy: false });
      notify();
    },
    succeeded(target: Target) {
      if (blocked.delete(target)) notify();
    },
  };
}
