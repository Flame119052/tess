import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Whether this environment offers "Share with guest". New guest links need the hosted tunnel
 * this fork removed, so the action stays hidden while old projections remain decodable.
 */
export function useCanShareWithGuest(_environmentId: EnvironmentId | null): boolean {
  return false;
}
