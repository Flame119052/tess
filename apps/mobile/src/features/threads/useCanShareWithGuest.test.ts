import { describe, expect, it } from "vite-plus/test";

import { useCanShareWithGuest } from "./useCanShareWithGuest";

describe("useCanShareWithGuest", () => {
  it("stays hidden because this fork has no hosted tunnel for guest links", () => {
    expect(useCanShareWithGuest(null)).toBe(false);
  });
});
