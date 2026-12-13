import { assert, describe, it } from "@effect/vitest";

import * as DesktopQuitIntent from "./DesktopQuitIntent.ts";

describe("DesktopQuitIntent copy", () => {
  it("labels an ordinary quit as quitting Tess, never as a shutdown", () => {
    const copy = DesktopQuitIntent.desktopQuitDialogCopy("quit");

    assert.deepEqual([copy.moveButton, copy.overrideButton], ["Move Tess and quit", "Quit anyway"]);
    assert.equal(copy.moveReason, "The user is quitting Tess.");
    assert.isFalse(copy.detail.toLowerCase().includes("shut"));
    assert.isFalse(copy.failureMessage.toLowerCase().includes("shut"));
    assert.equal(
      copy.failureDetail,
      "No linked computer took over in time. You can quit Tess anyway.",
    );
  });

  it("labels only positively identified shutdowns with shutdown wording", () => {
    const copy = DesktopQuitIntent.desktopQuitDialogCopy("shutdown");

    assert.deepEqual(
      [copy.moveButton, copy.overrideButton],
      ["Move Tess and shut down", "Shut down anyway"],
    );
    assert.equal(copy.moveReason, "The active computer is shutting down.");
    assert.include(copy.detail, "Shutdown is paused");
    assert.include(copy.failureMessage, "before shutdown");
    assert.equal(
      copy.failureDetail,
      "No linked computer took over in time. You can shut down anyway.",
    );
  });

  it("labels session end without claiming a machine shutdown", () => {
    const sessionEnd = DesktopQuitIntent.desktopQuitIntentCopy("session-end");
    assert.equal(sessionEnd.moveReason, "The active computer's session is ending.");
    assert.isFalse(sessionEnd.moveReason.toLowerCase().includes("shutting down"));
  });
});

describe("DesktopQuitIntent ownership", () => {
  it("requires matching non-empty string ids for local ownership", () => {
    assert.isTrue(
      DesktopQuitIntent.isActiveLocalOwner({ activeHostId: "host-1", localHostId: "host-1" }),
    );
    assert.isFalse(
      DesktopQuitIntent.isActiveLocalOwner({ activeHostId: "host-2", localHostId: "host-1" }),
    );
    assert.isFalse(
      DesktopQuitIntent.isActiveLocalOwner({ activeHostId: null, localHostId: "host-1" }),
    );
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner({}));
    // Both ids missing must not pass as a vacuous match.
    assert.isFalse(
      DesktopQuitIntent.isActiveLocalOwner({ activeHostId: undefined, localHostId: undefined }),
    );
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner({ activeHostId: "", localHostId: "" }));
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner({ activeHostId: 123, localHostId: 123 }));
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner(null));
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner({ activeHostId: " ", localHostId: " " }));
    assert.isFalse(DesktopQuitIntent.isActiveLocalOwner("host-1"));
  });

  it("counts a move only on positive evidence ownership left this host", () => {
    assert.isTrue(DesktopQuitIntent.hasMovedAwayFrom({ activeHostId: "host-2" }, "host-1"));
    assert.isFalse(DesktopQuitIntent.hasMovedAwayFrom({ activeHostId: null }, "host-1"));
    assert.isFalse(DesktopQuitIntent.hasMovedAwayFrom({ activeHostId: "host-1" }, "host-1"));
    assert.isFalse(DesktopQuitIntent.hasMovedAwayFrom({}, "host-1"));
    assert.isFalse(DesktopQuitIntent.hasMovedAwayFrom({ activeHostId: 123 }, "host-1"));
    assert.isFalse(DesktopQuitIntent.hasMovedAwayFrom(null, "host-1"));
  });
});
