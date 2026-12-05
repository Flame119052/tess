import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

/**
 * Whether this environment offers "Share with guest". New guest links need the hosted tunnel
 * this fork removed, so the action stays hidden while old projections remain decodable.
 */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);
