import type {
  TessDreamJournal,
  TessDreamSummary,
  TessRsiProposal,
  TessRsiProposalStatus,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  latestDream,
  nextDream,
  proposalActions,
  sessionActivity,
  summarizeDream,
  visibleProposals,
  type TessHomeSessionSnapshot,
} from "./TessHomeMindLogic";

const snapshot = (overrides: Partial<TessHomeSessionSnapshot>): TessHomeSessionSnapshot => ({
  waitingApprovals: 0,
  working: false,
  sessionState: "ended",
  messages: 0,
  ready: true,
  ...overrides,
});

it("says what Tess is doing this session, most urgent first", () => {
  expect(sessionActivity(snapshot({ waitingApprovals: 2, working: true }))).toEqual({
    kind: "waiting-for-approval",
    count: 2,
  });
  expect(sessionActivity(snapshot({ working: true, sessionState: "active" }))).toEqual({
    kind: "working",
  });
  expect(sessionActivity(snapshot({ sessionState: "awaiting_end_decision" }))).toEqual({
    kind: "wrapping-up",
  });
  expect(sessionActivity(snapshot({ sessionState: "active", messages: 7 }))).toEqual({
    kind: "in-session",
    messages: 7,
  });
  expect(sessionActivity(snapshot({}))).toEqual({ kind: "ready" });
  expect(sessionActivity(snapshot({ ready: false }))).toEqual({ kind: "not-set-up" });
});

const control = (overrides: {
  readonly enabled?: boolean;
  readonly status?: string;
  readonly lastStarted?: number | null;
  readonly intervalMs?: number;
}) => ({
  settings: {
    enabled: overrides.enabled ?? true,
    allowRemote: false,
    idleMs: 60_000,
    intervalMs: overrides.intervalMs ?? 3_600_000,
    dailyInputBytes: 100_000,
    outputTokens: 512,
  },
  status: overrides.status ?? "completed",
  lastStarted: overrides.lastStarted ?? null,
});

it("works out the next dream from the last one and the dream interval", () => {
  const now = 10_000_000;
  expect(nextDream(control({ enabled: false }), now)).toEqual({ kind: "off" });
  expect(nextDream(control({ status: "running" }), now)).toEqual({ kind: "running" });
  expect(nextDream(control({ lastStarted: now - 60_000 }), now)).toEqual({
    kind: "after",
    at: now - 60_000 + 3_600_000,
  });
  expect(nextDream(control({ lastStarted: now - 7_200_000 }), now)).toEqual({
    kind: "while-away",
  });
  expect(nextDream(control({}), now)).toEqual({ kind: "while-away" });
});

const dream = (created: number): TessDreamSummary => ({
  id: `dream-${created}`,
  created,
  model: "model",
  status: "completed",
});

it("picks the newest dream however the list is ordered", () => {
  expect(latestDream([dream(1), dream(9), dream(4)])?.created).toBe(9);
  expect(latestDream([])).toBeNull();
});

const change = (text: string, status: string): TessDreamJournal["changes"][number] => ({
  id: `change-${text}`,
  operation: "remember",
  subject: "owner",
  scope: "user",
  text,
  reason: "because",
  layer: "semantic",
  sources: [],
  targetId: null,
  targetRevision: null,
  previousText: null,
  status,
  resultId: null,
});

const journal = (changes: TessDreamJournal["changes"]): TessDreamJournal => ({
  id: "dream-1",
  created: 1,
  model: "model",
  status: "completed",
  changes,
});

it("summarizes a dream in one plain line with counts", () => {
  expect(
    summarizeDream(
      journal([
        change("  Prefers   quiet mornings  ", "accepted"),
        change("Likes tea", "rejected"),
        change("Waiting one", "pending"),
        change("Old one", "rolled_back"),
      ]),
    ),
  ).toEqual({
    total: 4,
    kept: 1,
    turnedDown: 1,
    waiting: 1,
    undone: 1,
    headline: "Waiting one",
  });
  expect(summarizeDream(journal([])).headline).toBeNull();
  const long = summarizeDream(journal([change("a ".repeat(100), "accepted")])).headline ?? "";
  expect(long.length).toBeLessThanOrEqual(140);
  expect(long.endsWith("…")).toBe(true);
});

it("gives every proposal a way forward and a way back that the server accepts", () => {
  expect(proposalActions("pending")).toEqual(["approve", "turn-down"]);
  expect(proposalActions("applied")).toEqual(["undo"]);
  expect(proposalActions("approved")).toEqual([]);
  expect(proposalActions("rejected")).toEqual([]);
  expect(proposalActions("rolled_back")).toEqual([]);
});

const proposal = (id: string, status: TessRsiProposalStatus): TessRsiProposal => ({
  id,
  variantId: `variant-${id}`,
  layer: "tess-memory",
  target: "memory",
  title: `Change ${id}`,
  summary: "",
  evidence: [],
  artifact: { kind: "mind-policy", label: "policy", before: "{}", after: "{}" },
  status,
  requiresOwnerApproval: true,
  reviewerReasons: [],
  rollbackCommand: "undo",
  createdAt: "2026-12-10T00:00:00.000Z",
  resolvedAt: null,
  approver: null,
});

it("shows pending proposals first, then changes in use, without repeats", () => {
  const pending = proposal("p1", "pending");
  const applied = proposal("a1", "applied");
  const rejected = proposal("r1", "rejected");
  const visible = visibleProposals({
    pendingProposals: [pending],
    recentProposals: [rejected, pending, applied],
  });
  expect(visible.map((entry) => entry.id)).toEqual(["p1", "a1", "r1"]);
});
