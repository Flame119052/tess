import { assert, describe, it } from "@effect/vitest";

import {
  compareUrl,
  containmentFromCompareStatus,
  resolveContainment,
  shouldAutoRestore,
} from "./DesktopCustomFrontendAutoRestore.ts";

const DEV_SHA = "a".repeat(40);
const BUILD_SHA = "b".repeat(40);

describe("DesktopCustomFrontendAutoRestore", () => {
  it("builds the nightly repository compare URL", () => {
    assert.equal(
      compareUrl({
        repository: "Flame119052/tess",
        devCommitSha: DEV_SHA,
        buildCommitSha: BUILD_SHA,
      }),
      `https://api.github.com/repos/Flame119052/tess/compare/${DEV_SHA}...${BUILD_SHA}`,
    );
  });

  it("maps compare statuses to containment of the dev commit in the build", () => {
    assert.equal(containmentFromCompareStatus("identical"), "contains");
    assert.equal(containmentFromCompareStatus("ahead"), "contains");
    assert.equal(containmentFromCompareStatus("behind"), "not-contains");
    assert.equal(containmentFromCompareStatus("diverged"), "not-contains");
    assert.equal(containmentFromCompareStatus(undefined), "unknown");
    assert.equal(containmentFromCompareStatus(42), "unknown");
  });

  it("treats equal commits as contained without a compare status", () => {
    assert.equal(
      resolveContainment({ devCommitSha: DEV_SHA, buildCommitSha: DEV_SHA }),
      "contains",
    );
    assert.equal(
      resolveContainment({
        devCommitSha: DEV_SHA,
        buildCommitSha: BUILD_SHA,
        compareStatus: "ahead",
      }),
      "contains",
    );
    assert.equal(
      resolveContainment({
        devCommitSha: DEV_SHA,
        buildCommitSha: BUILD_SHA,
        compareStatus: "behind",
      }),
      "not-contains",
    );
    assert.equal(
      resolveContainment({ devCommitSha: DEV_SHA, buildCommitSha: BUILD_SHA }),
      "unknown",
    );
    assert.equal(
      resolveContainment({ devCommitSha: undefined, buildCommitSha: BUILD_SHA }),
      "unknown",
    );
    assert.equal(
      resolveContainment({ devCommitSha: DEV_SHA, buildCommitSha: undefined }),
      "unknown",
    );
    assert.equal(
      resolveContainment({ devCommitSha: "abc1234", buildCommitSha: BUILD_SHA }),
      "unknown",
    );
  });

  it("auto-restores only on positive proof for an unpinned stamped selection", () => {
    const base = { commitSha: DEV_SHA, pinned: false, buildCommitSha: BUILD_SHA };
    assert.isTrue(shouldAutoRestore({ ...base, containment: "contains" }));
    assert.isFalse(shouldAutoRestore({ ...base, containment: "not-contains" }));
    assert.isFalse(shouldAutoRestore({ ...base, containment: "unknown" }));
    assert.isFalse(shouldAutoRestore({ ...base, pinned: true, containment: "contains" }));
    assert.isFalse(shouldAutoRestore({ ...base, commitSha: undefined, containment: "contains" }));
    assert.isFalse(
      shouldAutoRestore({ ...base, buildCommitSha: undefined, containment: "contains" }),
    );
  });
});
