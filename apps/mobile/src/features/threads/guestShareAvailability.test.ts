import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest } from "./guestShareAvailability";

describe("mobile guest sharing availability", () => {
  it("stays unavailable because this fork has no hosted tunnel for guest links", () => {
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: true } })).toBe(false);
    expect(canShareWithGuest(false, { settings: { guestSharingEnabled: true } })).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
  });
});
