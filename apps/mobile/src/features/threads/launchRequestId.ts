/**
 * One intentional launch's idempotency key: stable while its inputs are unchanged
 * (retry/double-tap dedupes server-side), fresh when they change, so a second
 * launch in the same sheet never replays the first task.
 */
export interface LaunchAttempt {
  readonly key: string;
  readonly id: string;
}

export function resolveLaunchAttempt(
  current: LaunchAttempt | null,
  key: string,
  freshId: () => string,
): LaunchAttempt {
  return current !== null && current.key === key ? current : { key, id: freshId() };
}
