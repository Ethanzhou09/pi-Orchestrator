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
