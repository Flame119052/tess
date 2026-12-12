// oxlint-disable effecttsgo/global-date -- Formats persisted evidence timestamps without reading the clock.
import type { DreamProposal } from "./DreamJournal.ts";
import type { MemoryLayer, MemorySubject } from "../memory/MemoryStore.ts";

export interface DreamPlannerAlias {
  readonly phrase: string;
  readonly entityId: string;
  readonly scope: string;
  readonly subject: string;
}

export interface DreamPlannerMemory {
  readonly id: string;
  readonly text: string;
  readonly kind: "semantic" | "episodic";
  readonly scope: string;
  readonly subject: string;
  readonly layer: MemoryLayer;
  readonly confidence: number;
  readonly pinned: boolean;
  readonly created: number;
  readonly supersededBy: string | null;
  readonly archived?: boolean;
  readonly provenance?: string;
  readonly sourceExcerpt?: string;
}

interface Fact {
  readonly memory: DreamPlannerMemory;
  readonly key: string;
  readonly value: string;
  readonly render: (value: string) => string;
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
const date = (created: number) => new Date(created).toISOString().slice(0, 10);

function factFrom(memory: DreamPlannerMemory): Fact | null {
  if (memory.subject !== "owner") return null;
  const text = memory.text.replace(/\s+/g, " ").trim();
  const attribute = text.match(
    /^(?:krish|owner)'s\s+([\p{L}\p{N} _-]{2,60}?)\s+is\s+([^.!?\n]{2,160})\.?$/iu,
  );
  if (attribute?.[1] && attribute[2]) {
    const attributeName = attribute[1].trim();
    const key = attributeName.toLocaleLowerCase("en-US");
    return {
      memory,
      key: `attribute:${key}`,
      value: attribute[2].trim(),
      render: (value) => `Krish's ${attributeName} is ${value}`,
    };
  }
  const answerLength = text.match(
    /^(?:i|krish|owner)\s+prefer(?:s)?\s+(short|concise|brief|balanced|detailed|long)\s+answers?\.?$/iu,
  );
  if (answerLength?.[1]) {
    const raw = answerLength[1].toLocaleLowerCase("en-US");
    const value =
      raw === "concise" || raw === "brief" ? "short" : raw === "long" ? "detailed" : raw;
    return {
      memory,
      key: "preference:answer-length",
      value,
      render: (next) => `Krish prefers ${next} answers`,
    };
  }
  return null;
}

const proposalKey = (proposal: DreamProposal) =>
  [
    proposal.operation ?? "upsert_memory",
    proposal.subject,
    proposal.scope,
    proposal.targetId ?? "",
    proposal.text ?? "",
  ].join("\u0000");

/**
 * The deterministic floor for dreaming. A remote model may add proposals later, but these rules
 * are the safety-critical consolidation path: every output is copied from current memories and
 * carries the ids that justified it.
 */
export function planDream(input: {
  readonly memories: readonly DreamPlannerMemory[];
  readonly aliases?: readonly DreamPlannerAlias[];
  readonly now: number;
}): DreamProposal[] {
  const current = input.memories.filter(
    (memory) => memory.supersededBy === null && memory.archived !== true,
  );
  const proposals: DreamProposal[] = [];

  const exact = new Map<string, DreamPlannerMemory[]>();
  for (const memory of current) {
    const key = [memory.subject, memory.scope, memory.layer, normalize(memory.text)].join("\u0000");
    exact.set(key, [...(exact.get(key) ?? []), memory]);
  }
  for (const duplicates of exact.values()) {
    if (duplicates.length < 2) continue;
    const ordered = duplicates.toSorted(
      (a, b) => a.created - b.created || a.id.localeCompare(b.id),
    );
    const canonical = ordered.at(-1);
    if (!canonical) continue;
    for (const duplicate of ordered.slice(0, -1)) {
      proposals.push({
        operation: "archive_memory",
        subject: duplicate.subject as MemorySubject,
        scope: duplicate.scope,
        targetId: duplicate.id,
        text: duplicate.text,
        reason: `Duplicate of a current memory from ${date(canonical.created)}; archive keeps retrieval small without deleting history.`,
        sourceIds: [canonical.id, duplicate.id],
        layer: duplicate.layer,
      });
    }
  }

  const facts = new Map<string, Fact[]>();
  for (const memory of current) {
    const fact = factFrom(memory);
    if (!fact) continue;
    const key = `${memory.scope}\u0000${fact.key}`;
    facts.set(key, [...(facts.get(key) ?? []), fact]);
  }
  const contradictionSources = new Map<string, string[]>();
  for (const group of facts.values()) {
    const ordered = group.toSorted(
      (a, b) => a.memory.created - b.memory.created || a.memory.id.localeCompare(b.memory.id),
    );
    const latest = ordered.at(-1);
    if (!latest) continue;
    const olderDifferent = ordered.filter(
      (fact) => normalize(fact.value) !== normalize(latest.value),
    );
    if (olderDifferent.length === 0) continue;
    const target =
      olderDifferent.find((fact) => fact.memory.layer !== "episodic")?.memory ??
      olderDifferent[0]?.memory;
    if (!target) continue;
    contradictionSources.set(target.scope, [
      ...(contradictionSources.get(target.scope) ?? []),
      ...ordered.map((fact) => fact.memory.id),
    ]);
    proposals.push({
      operation: "upsert_memory",
      subject: "owner",
      scope: target.scope,
      targetId: target.id,
      text: latest.render(latest.value),
      reason: `Evidence from ${date(latest.memory.created)} supersedes the older value while the older revision stays in memory history.`,
      sourceIds: ordered.map((fact) => fact.memory.id),
      layer: "profile",
    });
  }

  const existingAliases = new Set(
    (input.aliases ?? []).map((alias) =>
      [alias.subject, alias.scope, alias.phrase, alias.entityId].join("\u0000"),
    ),
  );
  for (const memory of current) {
    const alias = memory.text.match(
      /^([\p{L}\p{N} _-]{2,60})\s+(?:means|stands for)\s+([\p{L}\p{N}:._ /-]{2,120})\.?$/iu,
    );
    if (!alias?.[1] || !alias[2]) continue;
    const phrase = alias[1].trim().toLocaleLowerCase("en-US");
    const entityId = alias[2].trim();
    if (existingAliases.has([memory.subject, memory.scope, phrase, entityId].join("\u0000")))
      continue;
    proposals.push({
      operation: "upsert_memory",
      subject: memory.subject as MemorySubject,
      scope: memory.scope,
      targetId: memory.id,
      text: memory.text,
      reason:
        "Explicit alias evidence is restated from its source so review can derive the scoped alias without inventing an expansion.",
      sourceIds: [memory.id],
      layer: memory.layer,
    });
  }

  const inferenceText =
    "Inference: Krish's preferences can change; Tess should use the newest dated evidence and preserve the older value as history.";
  for (const [scope, sources] of contradictionSources) {
    const evidenceIds = [...new Set(sources)].slice(0, 8);
    const inferenceExists = current.some(
      (memory) =>
        memory.subject === "owner" &&
        memory.scope === scope &&
        normalize(memory.text) === normalize(inferenceText),
    );
    if (evidenceIds.length >= 2 && !inferenceExists) {
      proposals.push({
        operation: "upsert_memory",
        subject: "owner",
        scope,
        text: inferenceText,
        reason:
          "Reflection over the dated preference corrections listed in sources. This is an inference, not a directly stated fact.",
        sourceIds: evidenceIds,
        layer: "procedural",
      });
    }
  }

  const archiveBefore = input.now - 30 * 86_400_000;
  for (const memory of current) {
    if (
      memory.kind !== "episodic" ||
      memory.created >= archiveBefore ||
      memory.pinned ||
      memory.confidence >= 0.9 ||
      memory.text.startsWith("Decision:")
    )
      continue;
    proposals.push({
      operation: "archive_memory",
      subject: memory.subject as MemorySubject,
      scope: memory.scope,
      targetId: memory.id,
      text: memory.text,
      reason:
        "Episodic memory is older than thirty days, low-confidence, unpinned, and not a decision; archive removes it from hot retrieval while keeping it inspectable.",
      sourceIds: [memory.id],
      layer: memory.layer,
    });
  }

  const seen = new Set<string>();
  return proposals
    .filter((proposal) => {
      const key = proposalKey(proposal);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);
}
