import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The host is being asked something on behalf of one nested REPL call (a
 * permission prompt, `AskUserQuestion`, `ExitPlanMode`).
 *
 * Claude Code pauses the script wall clock while a prompt is open and arms its
 * per-call watchdog only once the call reaches the `executing` phase, so waiting
 * for a human costs neither budget. Our permission layer sits several layers
 * below `replRuntime`, so the waiting call is carried down through
 * `AsyncLocalStorage` instead of a global: concurrent scripts and concurrent
 * nested calls each keep their own hold.
 */
type HostAskedHandler = () => () => void;

const hostAskedStorage = new AsyncLocalStorage<HostAskedHandler>();

/** Run `fn` with `onHostAsked` as the ambient handler for permission waits. */
export function runWithHostAsked<T>(
  onHostAsked: HostAskedHandler,
  fn: () => T,
): T {
  return hostAskedStorage.run(onHostAsked, fn);
}

/**
 * Mark the host as being asked for the current nested call and return the
 * release function. A no-op outside a script call — flat tool calls have no
 * script budget or watchdog to pause.
 */
export function markHostAsked(): () => void {
  const handler = hostAskedStorage.getStore();
  return handler ? handler() : () => {};
}

/** Await `ask` while the ambient nested call is marked as waiting on the host. */
export async function waitOnHostAnswer<T>(ask: () => Promise<T>): Promise<T> {
  const release = markHostAsked();
  try {
    return await ask();
  } finally {
    release();
  }
}
