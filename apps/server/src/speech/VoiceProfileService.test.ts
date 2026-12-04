import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VoiceProfileService from "./VoiceProfileService.ts";

const pcmWithMarker = (marker: number) => {
  const pcm = new Float32Array(1_600);
  pcm[0] = marker;
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
};

const embeddingForMarker = (pcm: Float32Array) => {
  const marker = pcm[0] ?? 0;
  const vector = new Array(8).fill(0);
  vector[marker < 0 ? 5 : marker < 0.5 ? 0 : 3] = 1;
  return vector;
};

const makeLayer = () =>
  VoiceProfileService.layerTest({
    settings: { minSamplesForProfile: 2, maxClips: 20 },
    extractEmbedding: (pcm) => Effect.succeed(embeddingForMarker(pcm)),
  }).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-profile-test-" })),
    Layer.provideMerge(NodeServices.layer),
  );

it.layer(makeLayer())("VoiceProfileService", (it) => {
  it.effect("records clips, separates owner and guest subjects, and clears local voice data", () =>
    Effect.gen(function* () {
      const profiles = yield* VoiceProfileService.VoiceProfileService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;

      const unavailable = yield* profiles.observe(pcmWithMarker(0), "host_mic");
      expect(unavailable.status).toBe("unavailable");
      expect(unavailable.speakerMatch).toBe("unavailable");
      expect(unavailable.memorySubject).toBe("unknown");

      const modelPath = path.join(config.stateDir, "speaker.onnx");
      yield* fs.writeFile(modelPath, new Uint8Array([1]));
      yield* profiles.updateSettings({ modelPath });

      yield* profiles.observe(pcmWithMarker(0.1), "host_mic");
      const ownerPromoted = yield* profiles.observe(pcmWithMarker(0.1), "host_mic");
      expect(ownerPromoted.status).toBe("recorded");
      expect(ownerPromoted.profileId).toBe("vp_1");
      yield* profiles.setOwner(ownerPromoted.profileId!);

      const owner = yield* profiles.observe(pcmWithMarker(0.1), "host_mic");
      expect(owner.speakerMatch).toBe("matched");
      expect(owner.memorySubject).toBe("owner");
      expect(owner.clipId).not.toBeNull();

      yield* profiles.observe(pcmWithMarker(1), "host_mic");
      const guestPromoted = yield* profiles.observe(pcmWithMarker(1), "host_mic");
      expect(guestPromoted.profileId).toBe("vp_2");
      expect(guestPromoted.createdProfile).toBe(true);
      const guest = yield* profiles.observe(pcmWithMarker(1), "host_mic");
      expect(guest.speakerMatch).toBe("mismatched");
      expect(guest.memorySubject).toBe("guest:vp_2");

      const unknown = yield* profiles.observe(pcmWithMarker(-0.6), "host_mic");
      expect(unknown.profileId).toBeNull();
      expect(unknown.memorySubject).toBe("unknown");

      const state = yield* profiles.state;
      expect(state.profiles.map((profile) => profile.name)).toEqual(["Voice 1", "Voice 2"]);
      expect(state.totalClipCount).toBeGreaterThan(0);

      const guestClips = yield* profiles.listClips({ profileId: "vp_2" });
      expect(guestClips.clips.length).toBeGreaterThan(0);
      const clipsDir = path.join(config.stateDir, "voice", "profiles", "clips");
      const beforeNames = yield* fs.readDirectory(clipsDir);
      expect(beforeNames.length).toBeGreaterThan(0);

      yield* profiles.deleteProfile("vp_2");
      const afterDelete = yield* profiles.listClips({ profileId: "vp_2" });
      expect(afterDelete.clips).toEqual([]);

      const cleared = yield* profiles.clearAll;
      expect(cleared.profiles).toEqual([]);
      expect(cleared.candidates).toEqual([]);
      expect(cleared.totalClipCount).toBe(0);
      const afterNames = yield* fs.readDirectory(clipsDir);
      expect(afterNames).toEqual([]);
    }),
  );
});
