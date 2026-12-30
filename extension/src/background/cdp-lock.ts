/**
 * Shared per-tab serialization queue for `chrome.debugger` sessions across
 * `FlowBackgroundCoordinator` and `BrowserControlCoordinator`, preventing
 * concurrent `Another debugger is already attached` errors on the same tab.
 */
const tabDebuggerChains = new Map<number, Promise<void>>();

export function serializeTabDebuggerTask<T>(tabId: number, task: () => Promise<T>): Promise<T> {
  const prev = tabDebuggerChains.get(tabId) ?? Promise.resolve();
  const run = prev.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  tabDebuggerChains.set(tabId, settled);
  void settled.finally(() => {
    if (tabDebuggerChains.get(tabId) === settled) {
      tabDebuggerChains.delete(tabId);
    }
  });
  return run;
}
