import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest } from "./canShareWithGuest";

describe("canShareWithGuest", () => {
  it("stays hidden because this fork has no hosted tunnel for guest links", () => {
    expect(canShareWithGuest(null)).toBe(false);
  });
});
