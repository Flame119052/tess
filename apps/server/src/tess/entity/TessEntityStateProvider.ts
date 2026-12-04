// @effect-diagnostics nodeBuiltinImport:off -- migration artifacts are byte-for-byte files, so their checksums use Node crypto.
import {
  TESS_ENTITY_PERSONALITY_ARTIFACTS,
  TessEntityKernelGenome,
  type TessEntityArtifact,
  type TessEntityKernelMemory,
  type TessEntityKernelState,
  type TessEntityPartialReply,
  type TessEntityPortableState,
  TessOwnerProfile,
  type TessEntityWorkReference,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TessKernelService from "../TessKernelService.ts";
import * as TessLiveAwarenessService from "../TessLiveAwarenessService.ts";
import * as TessProactiveService from "../TessProactiveService.ts";
import * as TessRuntimeService from "../TessRuntimeService.ts";
import { TessEntityStateProvider, TessEntityStateProviderError } from "./TessEntityService.ts";

type Row = Readonly<Record<string, unknown>>;

const decodeGenome = Schema.decodeUnknownSync(TessEntityKernelGenome);
const decodeOwnerProfile = Schema.decodeUnknownSync(TessOwnerProfile);
const isStateProviderError = Schema.is(TessEntityStateProviderError);
const text = (value: unknown) => String(value);
const number = (value: unknown) => Number(value);
const boolean = (value: unknown) => Number(value) === 1;
const nullableText = (value: unknown) =>
  value === null || value === undefined ? null : String(value);
const embeddingBase64 = (value: unknown) =>
  value instanceof Uint8Array ? Buffer.from(value).toString("base64") : null;

const providerError = (
  operation: "capture" | "restore" | "quiesce" | "activate" | "deactivate",
  cause: unknown,
) =>
  new TessEntityStateProviderError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const isoNow = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

const safeArtifactPath = (relativePath: string) =>
  !relativePath.startsWith("/") &&
  !relativePath.startsWith("\\") &&
  !relativePath.split(/[\\/]/).includes("..");

const captureKernelState = (rows: {
  readonly memories: ReadonlyArray<Row>;
  readonly ownerProfile: Row | undefined;
  readonly genomes: ReadonlyArray<Row>;
  readonly genomeHead: Row | undefined;
  readonly observations: ReadonlyArray<Row>;
  readonly proposals: ReadonlyArray<Row>;
}): TessEntityKernelState => ({
  memories: rows.memories.map((row): TessEntityKernelMemory => ({
    id: text(row.id),
    kind: row.kind === "semantic" ? "semantic" : "episodic",
    text: text(row.text),
    scope: text(row.scope),
    provenance: text(row.provenance),
    confidence: number(row.confidence),
    pinned: boolean(row.pinned),
    created: number(row.created),
    revision: number(row.revision),
    supersededBy: nullableText(row.supersededBy),
    embeddingBase64: embeddingBase64(row.embedding),
  })),
  ownerProfile:
    rows.ownerProfile === undefined
      ? null
      : {
          profile: decodeOwnerProfile(JSON.parse(text(rows.ownerProfile.body))),
          revision: number(rows.ownerProfile.revision),
          updatedAt: number(rows.ownerProfile.updated),
        },
  genomeHead: nullableText(rows.genomeHead?.hash),
  genomes: rows.genomes.map((row) => ({
    hash: text(row.hash),
    genome: decodeGenome(JSON.parse(text(row.body))),
  })),
  observations: rows.observations.map((row) => ({
    id: text(row.id),
    scope: text(row.scope),
    preference: text(row.preference),
    thread: text(row.thread),
    created: number(row.created),
    consumed: boolean(row.consumed),
  })),
  proposals: rows.proposals.map((row) => ({
    id: text(row.id),
    scope: text(row.scope),
    preference: text(row.preference),
    expires: number(row.expires),
    status:
      row.status === "expired" || row.status === "ratified" || row.status === "dismissed"
        ? row.status
        : "open",
  })),
});

const restoreKernelState = (
  database: import("@t3tools/tess-kernel").TessDatabase,
  state: TessEntityKernelState,
) => {
  database.transaction(() => {
    database.sql.prepare("DELETE FROM memories").run();
    database.sql.prepare("DELETE FROM observations").run();
    database.sql.prepare("DELETE FROM proposals").run();
    database.sql.prepare("DELETE FROM genome_head").run();
    database.sql.prepare("DELETE FROM genomes").run();

    const insertMemory = database.sql.prepare(
      "INSERT INTO memories(id,kind,text,scope,provenance,confidence,pinned,created,revision,supersededBy,embedding) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    );
    for (const memory of state.memories) {
      insertMemory.run(
        memory.id,
        memory.kind,
        memory.text,
        memory.scope,
        memory.provenance,
        memory.confidence,
        Number(memory.pinned),
        memory.created,
        memory.revision,
        memory.supersededBy,
        memory.embeddingBase64 === null ? null : Buffer.from(memory.embeddingBase64, "base64"),
      );
    }

    if (state.ownerProfile !== null) {
      database.sql
        .prepare("UPDATE owner_profile SET body=?,revision=?,updated=? WHERE singleton=1")
        .run(
          JSON.stringify(state.ownerProfile.profile),
          state.ownerProfile.revision,
          state.ownerProfile.updatedAt,
        );
    }

    const insertGenome = database.sql.prepare("INSERT INTO genomes(hash,body) VALUES(?,?)");
    const writtenHashes = new Map<string, string>();
    for (const version of state.genomes) {
      const body = JSON.stringify(version.genome);
      const hash = sha256(body);
      insertGenome.run(hash, body);
      writtenHashes.set(version.hash, hash);
    }
    if (state.genomeHead !== null) {
      const head = writtenHashes.get(state.genomeHead) ?? null;
      if (head !== null) {
        database.sql.prepare("INSERT INTO genome_head VALUES(1,?)").run(head);
      }
    }

    const insertObservation = database.sql.prepare(
      "INSERT INTO observations(id,scope,preference,thread,created,consumed) VALUES(?,?,?,?,?,?)",
    );
    for (const observation of state.observations) {
      insertObservation.run(
        observation.id,
        observation.scope,
        observation.preference,
        observation.thread,
        observation.created,
        Number(observation.consumed),
      );
    }
    const insertProposal = database.sql.prepare(
      "INSERT INTO proposals(id,scope,preference,expires,status) VALUES(?,?,?,?,?)",
    );
    for (const proposal of state.proposals) {
      insertProposal.run(
        proposal.id,
        proposal.scope,
        proposal.preference,
        proposal.expires,
        proposal.status,
      );
    }
  });
};

const conversationsWithPartialReplies = (
  conversations: TessEntityPortableState["conversations"],
  partialReplies: ReadonlyArray<TessEntityPartialReply>,
): TessEntityPortableState["conversations"] => {
  const next = conversations.map((conversation) => ({
    ...conversation,
    messages: [...conversation.messages],
  }));
  for (const reply of partialReplies) {
    if (reply.partialText.trim().length === 0) continue;
    let conversation = next.find((entry) => entry.sessionId === reply.sessionId);
    if (conversation === undefined) {
      conversation = { sessionId: reply.sessionId, messages: [], updatedAt: reply.interruptedAt };
      next.push(conversation);
    }
    if (
      conversation.messages.some(
        (message) => message.role === "assistant" && message.content === reply.partialText,
      )
    ) {
      continue;
    }
    conversation.messages.push({ role: "assistant", content: reply.partialText });
    conversation.updatedAt = reply.interruptedAt;
  }
  return next;
};

/** The production bridge: runtime memory-in-motion, logical kernel tables, and file-backed traces/archives. */
export const layerRuntimeStateProvider = Layer.effect(
  TessEntityStateProvider,
  Effect.gen(function* () {
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    yield* runtime.setMigrationMode(true);
    const kernel = yield* TessKernelService.TessKernelService;
    const proactive = yield* TessProactiveService.TessProactiveService;
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const interruptedTurns = yield* Ref.make<
      ReadonlyArray<{
        turnId: string;
        sessionId: string;
        inputPreview: string;
        partialText?: string;
      }>
    >([]);

    const captureKernel = kernel
      .run((stores) =>
        captureKernelState({
          memories: stores.database.sql
            .prepare(
              "SELECT id,kind,text,scope,provenance,confidence,pinned,created,revision,supersededBy,embedding FROM memories ORDER BY id",
            )
            .all(),
          ownerProfile: stores.database.sql
            .prepare("SELECT body,revision,updated FROM owner_profile WHERE singleton=1")
            .get(),
          genomes: stores.database.sql.prepare("SELECT hash,body FROM genomes ORDER BY hash").all(),
          genomeHead: stores.database.sql
            .prepare("SELECT hash FROM genome_head WHERE singleton=1")
            .get(),
          observations: stores.database.sql
            .prepare(
              "SELECT id,scope,preference,thread,created,consumed FROM observations ORDER BY id",
            )
            .all(),
          proposals: stores.database.sql
            .prepare("SELECT id,scope,preference,expires,status FROM proposals ORDER BY id")
            .all(),
        }),
      )
      .pipe(Effect.mapError((cause) => providerError("capture", cause)));

    const captureArtifacts = Effect.gen(function* () {
      const tessDir = path.join(config.stateDir, "tess");
      const archiveDir = path.join(tessDir, "session-archives");
      const nowIso = yield* isoNow;
      const files: Array<{ readonly relativePath: string; readonly absolutePath: string }> = [];
      const tracePath = path.join(tessDir, "traces.jsonl");
      if (
        yield* fs
          .exists(tracePath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)))
      ) {
        files.push({ relativePath: "traces.jsonl", absolutePath: tracePath });
      }
      const sessionsPath = path.join(tessDir, "sessions.jsonl");
      if (
        yield* fs
          .exists(sessionsPath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)))
      ) {
        files.push({ relativePath: "sessions.jsonl", absolutePath: sessionsPath });
      }
      const fallbackAuthPath = path.join(tessDir, "entity", "fallback-auth.json");
      if (
        yield* fs
          .exists(fallbackAuthPath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)))
      ) {
        files.push({ relativePath: "entity/fallback-auth.json", absolutePath: fallbackAuthPath });
      }
      const archiveExists = yield* fs
        .exists(archiveDir)
        .pipe(Effect.mapError((cause) => providerError("capture", cause)));
      const archiveEntries = archiveExists
        ? yield* fs
            .readDirectory(archiveDir)
            .pipe(Effect.mapError((cause) => providerError("capture", cause)))
        : [];
      for (const entry of archiveEntries.sort()) {
        if (entry.endsWith(".json")) {
          files.push({
            relativePath: `session-archives/${entry}`,
            absolutePath: path.join(archiveDir, entry),
          });
        }
      }
      for (const relativePath of TESS_ENTITY_PERSONALITY_ARTIFACTS) {
        const absolutePath = path.join(tessDir, relativePath);
        if (
          yield* fs
            .exists(absolutePath)
            .pipe(Effect.mapError((cause) => providerError("capture", cause)))
        ) {
          files.push({ relativePath, absolutePath });
        }
      }
      const artifacts: TessEntityArtifact[] = [];
      for (const file of files) {
        const bytes = yield* fs
          .readFile(file.absolutePath)
          .pipe(Effect.mapError((cause) => providerError("capture", cause)));
        artifacts.push({
          path: file.relativePath,
          sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
          bytesBase64: Buffer.from(bytes).toString("base64"),
          updatedAt: nowIso,
        });
      }
      return artifacts;
    });

    const capture = Effect.gen(function* () {
      const portableRuntime = yield* runtime.exportPortableState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const interrupted = yield* Ref.get(interruptedTurns);
      const turnRefs: ReadonlyArray<TessEntityWorkReference> = interrupted.map((turn) => ({
        workId: turn.turnId,
        kind: "voice_turn" as const,
        label: `Interrupted voice turn: ${turn.inputPreview.slice(0, 80)}`,
        sourceHostId: descriptor.environmentId,
        disposition: "interrupted_at_step_boundary" as const,
        detail:
          "The old host stopped the provider stream at a turn boundary; retry or continue the conversation on the active host.",
      }));
      const confirmationRefs: ReadonlyArray<TessEntityWorkReference> =
        portableRuntime.pendingConfirmations.map((confirmation) => ({
          workId: confirmation.confirmationId,
          kind: "confirmation" as const,
          label: `Pending confirmation for ${confirmation.toolName}`,
          sourceHostId: descriptor.environmentId,
          disposition: "adopted_by_reference" as const,
          detail: confirmation.summary,
        }));
      const sessionStatuses = yield* Effect.forEach(
        portableRuntime.conversations.map((conversation) => conversation.sessionId),
        (sessionId) => runtime.sessionStatus(sessionId),
        { concurrency: 1 },
      );
      const proactiveState = yield* proactive.exportState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const liveState = yield* live.exportState.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const kernelState = yield* captureKernel;
      const artifacts = yield* captureArtifacts;
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError((cause) => providerError("capture", cause)),
      );
      const nowMs = yield* Clock.currentTimeMillis;
      const partialReplies: ReadonlyArray<TessEntityPartialReply> = interrupted.map((turn) => ({
        replyId: `partial-${turn.turnId}`,
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        input: turn.inputPreview,
        partialText: turn.partialText ?? "",
        interruptedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        generation: 1,
        replayRequested: false,
      }));
      return {
        settings: {
          tessRuntime: settings.tessRuntime,
          tessOwnerSettingsMigrationRevision: settings.tessOwnerSettingsMigrationRevision,
          tessVoiceHudEnabled: settings.tessVoiceHudEnabled,
          tessWakeWordEnabled: settings.tessWakeWordEnabled,
          tessWakeWordSensitivity: settings.tessWakeWordSensitivity,
          tessAutoSpeakResponses: settings.tessAutoSpeakResponses,
          tessFastRuntimeEnabled: settings.tessFastRuntimeEnabled,
          tessVoiceProfile: settings.tessVoiceProfile,
          tessModelSelection: settings.tessModelSelection,
          tessWakeModel: settings.tessWakeModel,
          ttsModelId: settings.ttsModelId,
          ttsVoiceId: settings.ttsVoiceId,
          ttsRate: settings.ttsRate,
          ttsModelUnloadTimeout: settings.ttsModelUnloadTimeout,
        },
        conversations: portableRuntime.conversations,
        sessionStatuses,
        pendingConfirmations: portableRuntime.pendingConfirmations,
        proactive: proactiveState,
        live: liveState,
        work: [...turnRefs, ...confirmationRefs],
        kernel: kernelState,
        artifacts,
        partialReplies,
        erasureTombstones: [],
      } satisfies TessEntityPortableState;
    }).pipe(
      Effect.mapError((cause) =>
        isStateProviderError(cause) ? cause : providerError("capture", cause),
      ),
    );

    const restoreArtifacts = Effect.fn("TessEntityStateProvider.restoreArtifacts")(
      function* (artifacts: ReadonlyArray<TessEntityArtifact>) {
        const tessDir = path.join(config.stateDir, "tess");
        const archiveDir = path.join(tessDir, "session-archives");
        const decoded = yield* Effect.forEach(
          artifacts,
          (artifact) =>
            Effect.gen(function* () {
              const archiveFile = artifact.path.match(/^session-archives\/[^\\/]+\.json$/);
              const expectedPath =
                artifact.path === "traces.jsonl" ||
                artifact.path === "sessions.jsonl" ||
                artifact.path === "mind.json" ||
                artifact.path === "dream-journal.jsonl" ||
                artifact.path === "rsi-ledger.jsonl" ||
                artifact.path === "entity/fallback-auth.json" ||
                archiveFile !== null;
              if (!safeArtifactPath(artifact.path) || !expectedPath) {
                return yield* providerError("restore", `Unsafe artifact path ${artifact.path}`);
              }
              const bytes = Buffer.from(artifact.bytesBase64, "base64");
              const actual = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
              if (actual !== artifact.sha256) {
                return yield* providerError(
                  "restore",
                  `Artifact ${artifact.path} failed its checksum.`,
                );
              }
              return { artifact, bytes };
            }),
          { concurrency: 1 },
        );

        for (const file of [
          "traces.jsonl",
          "sessions.jsonl",
          "mind.json",
          "dream-journal.jsonl",
          "rsi-ledger.jsonl",
          "entity/fallback-auth.json",
        ]) {
          yield* fs.remove(path.join(tessDir, file), { force: true });
        }
        const archiveExists = yield* fs.exists(archiveDir);
        if (archiveExists) {
          const entries = yield* fs.readDirectory(archiveDir);
          for (const entry of entries) {
            if (entry.endsWith(".json")) {
              yield* fs.remove(path.join(archiveDir, entry), { force: true });
            }
          }
        }

        for (const { artifact, bytes } of decoded) {
          const destination = path.join(tessDir, artifact.path);
          yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
          yield* fs.writeFile(destination, bytes);
        }
      },
      Effect.mapError((cause) =>
        isStateProviderError(cause) ? cause : providerError("restore", cause),
      ),
    );

    const restore = Effect.fn("TessEntityStateProvider.restore")(function* (
      state: TessEntityPortableState,
    ) {
      yield* runtime
        .importPortableState({
          conversations: conversationsWithPartialReplies(state.conversations, state.partialReplies),
          pendingConfirmations: state.pendingConfirmations,
          activeTurns: [],
        })
        .pipe(Effect.mapError((cause) => providerError("restore", cause)));
      yield* proactive
        .importState(state.proactive)
        .pipe(Effect.mapError((cause) => providerError("restore", cause)));
      yield* live
        .importState(state.live)
        .pipe(Effect.mapError((cause) => providerError("restore", cause)));
      yield* kernel
        .run((stores) => restoreKernelState(stores.database, state.kernel))
        .pipe(Effect.mapError((cause) => providerError("restore", cause)));
      yield* restoreArtifacts(state.artifacts);
      if (state.settings !== undefined) {
        yield* serverSettings
          .updateSettings({
            tessRuntime: state.settings.tessRuntime,
            tessOwnerSettingsMigrationRevision: state.settings.tessOwnerSettingsMigrationRevision,
            tessVoiceHudEnabled: state.settings.tessVoiceHudEnabled,
            tessWakeWordEnabled: state.settings.tessWakeWordEnabled,
            tessWakeWordSensitivity: state.settings.tessWakeWordSensitivity,
            tessAutoSpeakResponses: state.settings.tessAutoSpeakResponses,
            tessFastRuntimeEnabled: state.settings.tessFastRuntimeEnabled,
            tessVoiceProfile: state.settings.tessVoiceProfile,
            tessModelSelection: state.settings.tessModelSelection,
            tessWakeModel: state.settings.tessWakeModel,
            ttsModelId: state.settings.ttsModelId,
            ttsVoiceId: state.settings.ttsVoiceId,
            ttsRate: state.settings.ttsRate,
            ttsModelUnloadTimeout: state.settings.ttsModelUnloadTimeout,
          })
          .pipe(Effect.mapError((cause) => providerError("restore", cause)));
      }
    });

    return TessEntityStateProvider.of({
      capture,
      restore,
      quiesce: Effect.gen(function* () {
        const portableRuntime = yield* runtime.quiesceForMigration.pipe(
          Effect.mapError((cause) => providerError("quiesce", cause)),
        );
        yield* Ref.set(interruptedTurns, portableRuntime.activeTurns);
      }),
      activate: runtime.setMigrationMode(false).pipe(
        Effect.andThen(Ref.set(interruptedTurns, [])),
        Effect.mapError((cause) => providerError("activate", cause)),
      ),
      deactivate: runtime
        .setMigrationMode(true)
        .pipe(Effect.mapError((cause) => providerError("deactivate", cause))),
    });
  }),
);
