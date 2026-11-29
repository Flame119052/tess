import { describe, expect, it } from "vite-plus/test";
import { matchTessConfirmation } from "./tessConfirmation";

describe("matchTessConfirmation", () => {
  it("reads a plain yes, whatever casing or punctuation it arrives in", () => {
    for (const answer of ["yes", "Yes.", "YEAH!", "okay", "go ahead", "Do it.", "Tess, yes"]) {
      expect(matchTessConfirmation(answer)).toBe("approve");
    }
  });

  it("reads a plain no the same way", () => {
    for (const answer of [
      "no",
      "No.",
      "nope",
      "cancel",
      "don't",
      "Never mind.",
      "tess no thanks",
    ]) {
      expect(matchTessConfirmation(answer)).toBe("deny");
    }
  });

  it("leaves anything else for a new turn, even when it contains yes or no", () => {
    for (const answer of [
      "what threads are running",
      "no idea what that means",
      "yes and also delete the other one",
      "",
    ]) {
      expect(matchTessConfirmation(answer)).toBeNull();
    }
  });
});
