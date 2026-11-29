import { describe, expect, it } from "vite-plus/test";

import { interpretTessSessionReply, requestPinsSessionOpen } from "./tessSessionReply.ts";

describe("interpretTessSessionReply", () => {
  it.each([
    "Yes, keep this session open.",
    "Keep it open, I'm still working.",
    "Let's stay around a bit longer.",
    "Not yet.",
    "Don't end it.",
    "No, I'm still here.",
    "Go ahead and maintain this session.",
  ])("reads %j as keeping the session", (utterance) => {
    expect(interpretTessSessionReply(utterance)).toBe("keep");
  });

  it.each([
    "You can wrap up when idle.",
    "Yes, end it.",
    "Close this session, please.",
    "Go ahead and start fresh next time.",
    "That's all for now.",
    "Ok",
    "Sure",
  ])("reads %j as ending the session", (utterance) => {
    expect(interpretTessSessionReply(utterance)).toBe("end");
  });

  it.each(["What's the weather like?", "Thanks", "", "   "])("reads %j as neither", (utterance) => {
    expect(interpretTessSessionReply(utterance)).toBeNull();
  });
});

describe("requestPinsSessionOpen", () => {
  it("pins only when the reply names keeping the session itself open", () => {
    expect(requestPinsSessionOpen("Keep this session open.")).toBe(true);
    expect(requestPinsSessionOpen("Maintain this session")).toBe(true);
    expect(requestPinsSessionOpen("Leave this session open.")).toBe(true);
    // A plain "keep it" only buys the next window; the words have to name the session.
    expect(requestPinsSessionOpen("Keep it, I'm not done.")).toBe(false);
    expect(requestPinsSessionOpen("Keep going.")).toBe(false);
    expect(requestPinsSessionOpen("No")).toBe(false);
  });
});
