import { expect, it } from "vite-plus/test";
import { parseExpressiveSpeech, stripExpressiveDirectives } from "@t3tools/shared/expressiveSpeech";

import {
  evaluateFailoverLease,
  type HostHeartbeat,
  type LeaseState,
} from "./FailoverCoordinator.ts";
import {
  analyzePreVadProsody,
  calibrateOwnerProsodyBaseline,
  formatHeardAffectTag,
} from "./ProsodyAnalyzer.ts";
import { cosineSimilarity, scoreSpeakerEmbedding } from "./SpeakerIdentityPolicy.ts";

const heartbeat = (
  hostId: string,
  role: "imac_home" | "vps_standby",
  timestampMs: number,
  stateVersion: number,
): HostHeartbeat => ({
  hostId,
  role,
  timestampMs,
  stateVersion,
  capabilities: {
    foregroundComputerControl: role === "imac_home",
    backgroundWorkspace: true,
    visibleBrowser: role === "imac_home",
    headlessBrowser: true,
    workers: true,
  },
});

it("keeps the home lease fresh and fails over to VPS only after lease expiry", () => {
  const initial = evaluateFailoverLease({
    currentLease: null,
    homeHeartbeat: heartbeat("imac", "imac_home", 0, 4),
    standbyHeartbeat: null,
    homeOnlineSinceMs: 0,
    nowMs: 0,
  });
  expect(initial.lease.activeRole).toBe("imac_home");

  const grace = evaluateFailoverLease({
    currentLease: initial.lease,
    homeHeartbeat: null,
    standbyHeartbeat: heartbeat("vps", "vps_standby", 20_000, 5),
    homeOnlineSinceMs: null,
    nowMs: 20_000,
  });
  expect(grace.lease).toEqual(initial.lease);
  expect(grace.reason).toBe("home_grace_period");

  const failover = evaluateFailoverLease({
    currentLease: initial.lease,
    homeHeartbeat: null,
    standbyHeartbeat: heartbeat("vps", "vps_standby", 30_000, 5),
    homeOnlineSinceMs: null,
    nowMs: 30_000,
  });
  expect(failover.transitioned).toBe(true);
  expect(failover.lease.activeRole).toBe("vps_standby");
  expect(failover.computerUseStatus).toBe("mac_away");
});

it("returns home only after freshness, state catch-up, and the stability quorum", () => {
  const vpsLease: LeaseState = {
    activeHostId: "vps",
    activeRole: "vps_standby",
    leaseAcquiredAtMs: 0,
    leaseExpiresAtMs: 30_000,
    generation: 2,
    replicatedStateVersion: 8,
  };
  const input = {
    currentLease: vpsLease,
    homeHeartbeat: heartbeat("imac", "imac_home", 9_000, 8),
    standbyHeartbeat: heartbeat("vps", "vps_standby", 9_000, 8),
    homeOnlineSinceMs: 0,
    nowMs: 9_000,
  };
  expect(evaluateFailoverLease(input).reason).toBe("waiting_for_home_sync_and_quorum");

  const returned = evaluateFailoverLease({ ...input, nowMs: 10_000 });
  expect(returned.transitioned).toBe(true);
  expect(returned.lease.activeRole).toBe("imac_home");
  expect(returned.computerUseStatus).toBe("available");

  const staleHome = evaluateFailoverLease({
    ...input,
    homeHeartbeat: heartbeat("imac", "imac_home", 10_000, 7),
    nowMs: 10_000,
  });
  expect(staleHome.lease.activeRole).toBe("vps_standby");
});

it("parses expressive speech directives without leaking them into display text", () => {
  const parsed = parseExpressiveSpeech(
    'Hi <tone style="dry_wit">that is <em>definitely</em> production</tone><pause ms="250"/> — done.',
  );
  expect(parsed.displayText).toBe("Hi that is definitely production — done.");
  expect(stripExpressiveDirectives(parsed.displayText)).toBe(parsed.displayText);
  expect(parsed.dominantTone).toBe("dry_wit");
  expect(parsed.segments.map((segment) => [segment.text, segment.pauseBeforeMs])).toEqual([
    ["Hi", 0],
    ["that is definitely production", 0],
    ["— done.", 250],
  ]);
  expect(parsed.segments[1]?.speedMultiplier).toBe(0.92);
  expect(parsed.segments[1]?.emphasisWords).toEqual(["definitely"]);
});

it("treats speaker scoring as evidence only, never as a confirmation decision", () => {
  expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
  expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
});

it("returns a deterministic low-confidence result for too-short prosody input", () => {
  const result = analyzePreVadProsody(new Float32Array(100));
  expect(result.tone).toBe("neutral");
  expect(result.confidence).toBe(0);
  expect(result.cues).toEqual(["too_short"]);
  expect(formatHeardAffectTag(result)).toContain("tone pattern neutral");
  expect(formatHeardAffectTag(result)).toContain("uncertain");
});

it("calibrates an owner prosody baseline from deterministic voiced clips", () => {
  const clip = new Float32Array(8_000);
  for (let index = 0; index < clip.length; index++) {
    clip[index] = Math.sin((index / 16_000) * 2 * Math.PI * 140) * 0.2;
  }
  const baseline = calibrateOwnerProsodyBaseline([clip]);
  expect(baseline.pitchMedianHzMean).toBeGreaterThan(75);
  expect(baseline.rmsDbMean).toBeGreaterThan(-40);
});

it("scores an embedding against the enrolled owner centroid", () => {
  const result = scoreSpeakerEmbedding(
    [1, 0],
    {
      model: "test",
      threshold: 0.8,
      centroid: [1, 0],
      enrolled_clips: 1,
    },
    "host_mic",
  );
  expect(result).toMatchObject({ isOwner: true, score: 1, source: "host_mic" });
});
