import { describe, expect, it } from "@effect/vitest";
import { miniMaxAccountState } from "./accountStatus.ts";

describe("MiniMax account evidence", () => {
  it("recognizes only explicit account/read answers", () => {
    for (const [state, expected] of [
      ["authenticated", "authenticated"],
      ["reauthentication_required", "unauthenticated"],
      ["login_required", "unauthenticated"],
      ["temporarily_unavailable", undefined],
      ["authorizing", undefined],
    ] as const) {
      expect(miniMaxAccountState(JSON.stringify({ id: 2, result: { state } }))).toBe(expected);
      expect(miniMaxAccountState(JSON.stringify({ id: 1, result: { state } }))).toBeUndefined();
    }
    expect(miniMaxAccountState("bad output")).toBeUndefined();
  });
});
