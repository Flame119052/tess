import { EnvironmentId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const { environmentId } = vi.hoisted(() => ({
  environmentId: "guest-share-env" as EnvironmentId,
}));

vi.mock("~/state/presentation", async (original) => {
  const actual = await original<typeof import("~/state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      serverConfigsAtom: Atom.make(
        new Map([[environmentId, { settings: { guestSharingEnabled: true } }]]),
      ),
    },
  };
});

vi.mock("~/state/server", async (original) => {
  const actual = await original<typeof import("~/state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      createGuestShare: {
        ...actual.serverEnvironment.createGuestShare,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});

import { canShareWithGuestAtom } from "./guestShareAvailability";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("canShareWithGuestAtom", () => {
  it("hides guest sharing when T3 Connect public config is absent even if enabled on the server", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "");
    const registry = AtomRegistry.make();

    expect(registry.get(canShareWithGuestAtom(environmentId))).toBe(false);
  });

  it("allows guest sharing when T3 Connect public config and server beta are enabled", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    const registry = AtomRegistry.make();

    expect(registry.get(canShareWithGuestAtom(environmentId))).toBe(true);
  });
});
