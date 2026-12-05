import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuestAtom } from "./guestShareAvailability";

describe("canShareWithGuestAtom", () => {
  it("stays hidden because this fork has no hosted tunnel for guest links", () => {
    const registry = AtomRegistry.make();

    expect(registry.get(canShareWithGuestAtom("guest-share-env" as EnvironmentId))).toBe(false);
  });
});
