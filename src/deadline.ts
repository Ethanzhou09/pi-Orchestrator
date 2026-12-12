/** `seconds <= 0` (the default) disables the task deadline entirely. */
export function deadlineSignal(seconds: number): AbortSignal | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return AbortSignal.timeout(seconds * 1000);
}

/** Combine the user interrupt, the optional task deadline, and the host signal. */
export function taskSignal(interrupt: AbortSignal, deadlineSeconds: number, hostSignal?: AbortSignal): AbortSignal {
  const deadline = deadlineSignal(deadlineSeconds);
  return AbortSignal.any([interrupt, ...(deadline ? [deadline] : []), ...(hostSignal ? [hostSignal] : [])]);
}

/** Stop waiting for a provider or a read that ignores cancellation. Never detach a mutating tool. */
export async function waitForReadOnly<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let cancel!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([start(), interrupted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
