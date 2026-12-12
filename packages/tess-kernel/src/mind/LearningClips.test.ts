// oxlint-disable effecttsgo/node-builtin-import -- standalone kernel unit test uses a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { TessDatabase } from "../storage/TessDatabase.ts";
import { LearningClips } from "./LearningClips.ts";

const makeClips = (maxRows?: number) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-clips-"));
  const db = new TessDatabase(dir, () => Date.UTC(2026, 11, 5, 9, 0, 0));
  return {
    clips: new LearningClips(db, maxRows === undefined ? {} : { maxRows }),
    cleanup: () => {
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
};

describe("LearningClips", () => {
  it("records one reference per moment, keeping no audio", () => {
    const { clips, cleanup } = makeClips();
    try {
      expect(clips.record({ momentId: "moment-1", kind: "miss", sceneState: "on_call" })).not.toBe(
        null,
      );
      // The repeated call and the reaction to it are one utterance, so one clip.
      expect(clips.record({ momentId: "moment-1", kind: "miss", sceneState: "on_call" })).toBe(
        null,
      );
      expect(clips.size).toBe(1);
      expect(clips.pending()[0]).toMatchObject({
        momentId: "moment-1",
        kind: "miss",
        sceneState: "on_call",
      });
    } finally {
      cleanup();
    }
  });

  it("stays inside its row cap, dropping the least useful clip first", () => {
    const { clips, cleanup } = makeClips(3);
    try {
      // A call she answered rightly is worth less than a false call.
      clips.record({ momentId: "call-a", kind: "call", sceneState: "others_present" });
      clips.record({ momentId: "call-b", kind: "call", sceneState: "others_present" });
      clips.record({ momentId: "call-c", kind: "call", sceneState: "others_present" });
      clips.record({ momentId: "false-1", kind: "false_call", sceneState: "owner_alone" });
      expect(clips.size).toBe(3);
      expect(clips.maxRows).toBe(3);
      const kept = clips.pending();
      expect(kept[0]?.kind).toBe("false_call");
      expect(kept.filter((clip) => clip.kind === "call")).toHaveLength(2);
    } finally {
      cleanup();
    }
  });

  it("keeps the hardest clips first for the retrain", () => {
    const { clips, cleanup } = makeClips(8);
    try {
      clips.record({ momentId: "call", kind: "call", sceneState: "others_present" });
      clips.record({ momentId: "miss", kind: "miss", sceneState: "on_call" });
      const kinds = clips.pending().map((clip) => clip.kind);
      expect(kinds[0]).toBe("miss");
    } finally {
      cleanup();
    }
  });

  it("erases a stretch of time and nothing outside it", () => {
    const { clips, cleanup } = makeClips();
    try {
      clips.record({ momentId: "old", kind: "miss", sceneState: "on_call", at: 1_000 });
      clips.record({ momentId: "recent", kind: "miss", sceneState: "on_call", at: 9_000 });
      expect(clips.eraseTimeRange({ from: 0, to: 5_000 })).toBe(1);
      expect(clips.pending().map((clip) => clip.momentId)).toEqual(["recent"]);
    } finally {
      cleanup();
    }
  });
});
