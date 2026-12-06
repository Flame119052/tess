import type {
  TessDreamAction,
  TessDreamEvent,
  TessDreamJournal,
  TessDreamSummary,
  TessDreamSettings,
  TessDreamControlState,
  TessDreamRunResult,
} from "@t3tools/contracts";
import {
  DREAM_MODEL_SYSTEM_PROMPT,
  dreamModelUserPrompt,
  parseDreamModelProposals,
  planDream,
  type DreamPlannerAlias,
  type DreamPlannerMemory,
} from "@t3tools/tess-kernel";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BackgroundPolicy } from "../background/BackgroundPolicy.ts";
import { HostPowerMonitor } from "../background/HostPowerMonitor.ts";
import { TessKernelService } from "./TessKernelService.ts";
import { TessMindService } from "./mind/TessMindService.ts";
import { TessMemoryService } from "./TessMemoryService.ts";
import { TessModelClient } from "./TessModelClient.ts";
import { TessSessionLifecycle } from "./TessSessionLifecycle.ts";
import { TessSubscriptionAdapter } from "./TessSubscriptionAdapter.ts";
import { TessSessionArchiveError, TessSessionArchiveService } from "./TessSessionArchiveService.ts";
import { scrubTessText } from "./TessTracePrivacy.ts";

const LOCAL_DREAM_MODEL = "local-rule-based-v1";
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function isLocalModelEndpoint(value: string) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export class TessDreamError extends Schema.TaggedError<TessDreamError>()("TessDreamError", {
  code: Schema.Literals(["unavailable", "conflict_or_missing"]),
}) {
  override get message(): string {
    return "Tess could not complete the dream operation.";
  }
}

interface ActiveDream {
  readonly leaseId: string;
  readonly cancel: Deferred.Deferred<void>;
  readonly cancelled: Ref.Ref<boolean>;
}

export class TessDreamService extends Context.Service<
  TessDreamService,
  {
    readonly list: Effect.Effect<ReadonlyArray<TessDreamSummary>, TessDreamError>;
    readonly get: (id: string) => Effect.Effect<TessDreamJournal, TessDreamError>;
    readonly act: (action: TessDreamAction) => Effect.Effect<void, TessDreamError>;
    readonly control: Effect.Effect<TessDreamControlState, TessDreamError>;
    readonly setSettings: (
      settings: TessDreamSettings,
    ) => Effect.Effect<TessDreamControlState, TessDreamError>;
    readonly run: (input?: {
      readonly force?: boolean;
    }) => Effect.Effect<TessDreamRunResult, TessDreamError>;
    readonly cancel: () => Effect.Effect<{ readonly cancelled: boolean }, TessDreamError>;
    readonly events: Stream.Stream<TessDreamEvent>;
  }
>()("t3/tess/TessDreamService") {}

const skipped = (reason: string): TessDreamRunResult => ({
  status: "skipped",
  reason,
  dreamId: null,
  proposals: 0,
  model: null,
});

export const layer = Layer.effect(
  TessDreamService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const memory = yield* TessMemoryService;
    const lifecycleOption = yield* Effect.serviceOption(TessSessionLifecycle);
    const archivesOption = yield* Effect.serviceOption(TessSessionArchiveService);
    const mindOption = yield* Effect.serviceOption(TessMindService);
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const secretResolverOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
    const modelClientOption = yield* Effect.serviceOption(TessModelClient);
    const subscriptionOption = yield* Effect.serviceOption(TessSubscriptionAdapter);
    const powerOption = yield* Effect.serviceOption(HostPowerMonitor);
    const policyOption = yield* Effect.serviceOption(BackgroundPolicy);
    const events = yield* PubSub.unbounded<TessDreamEvent>();
    const activeRef = yield* Ref.make<ActiveDream | null>(null);
    const unavailable = () => new TessDreamError({ code: "unavailable" });
    const conflict = () => new TessDreamError({ code: "conflict_or_missing" });
    const publish = PubSub.publish(events, {
      type: "dream_changed",
    } satisfies TessDreamEvent).pipe(Effect.ignore);
    const list = kernel
      .run((stores) => stores.dreams.listRuns())
      .pipe(Effect.mapError(unavailable));
    const control = kernel
      .run((stores) => stores.dreamControl.get())
      .pipe(Effect.mapError(unavailable));
    const setSettings = Effect.fn("TessDreamService.setSettings")(function* (
      settings: TessDreamSettings,
    ) {
      const previous = yield* control;
      const state = yield* kernel
        .run((stores) => stores.dreamControl.update(settings))
        .pipe(Effect.mapError(unavailable));
      if (!settings.enabled || (previous.settings.allowRemote && !settings.allowRemote)) {
        const active = yield* Ref.get(activeRef);
        if (active !== null) {
          yield* Ref.set(active.cancelled, true);
          yield* Deferred.succeed(active.cancel, undefined);
        }
      }
      yield* publish;
      return state;
    });
    const get = Effect.fn("TessDreamService.get")(function* (id: string) {
      return yield* kernel.run((stores) => stores.dreams.list(id)).pipe(Effect.mapError(conflict));
    });

    const idleEvidence = Effect.fn("TessDreamService.idleEvidence")(function* (
      force: boolean,
      idleMs: number,
    ) {
      if (force) {
        return { machineIdleMs: Math.max(idleMs, 60_000), sessionIdleMs: Math.max(idleMs, 60_000) };
      }
      const power = Option.isSome(powerOption)
        ? yield* powerOption.value.snapshot.pipe(Effect.orElseSucceed(() => null))
        : null;
      const hostPolicyAllows = Option.isSome(policyOption)
        ? yield* policyOption.value.shouldRunHostWork.pipe(Effect.orElseSucceed(() => false))
        : power !== null;
      const machineIdleMs =
        !hostPolicyAllows ||
        power === null ||
        power.stale ||
        power.suspended ||
        power.idle !== "true"
          ? 0
          : power?.idleSeconds != null
            ? Math.max(0, power.idleSeconds * 1000)
            : 0;
      const sessionIdleMs = Option.isSome(lifecycleOption)
        ? yield* lifecycleOption.value.minimumIdleMs.pipe(Effect.orElseSucceed(() => 0))
        : 0;
      return { machineIdleMs, sessionIdleMs };
    });

    const planWithModel = Effect.fn("TessDreamService.planWithModel")(function* (input: {
      readonly memories: ReadonlyArray<DreamPlannerMemory>;
      readonly aliases: ReadonlyArray<DreamPlannerAlias>;
      readonly outputTokens: number;
      readonly allowRemote: boolean;
      readonly now: number;
      readonly leaseId: string;
    }): Effect.fn.Return<
      {
        readonly proposals: ReturnType<typeof planDream>;
        readonly model: string;
        readonly remote: boolean;
      },
      TessDreamError
    > {
      const local = {
        proposals: planDream({ memories: input.memories, aliases: input.aliases, now: input.now }),
        model: LOCAL_DREAM_MODEL,
        remote: false,
      };
      if (Option.isNone(settingsOption)) {
        if (!input.allowRemote) return local;
        return yield* new TessDreamError({ code: "unavailable" });
      }
      const settings = yield* settingsOption.value.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) return yield* new TessDreamError({ code: "unavailable" });
      const config = settings.value.tessRuntime;
      if (
        !input.allowRemote &&
        (config.providerMode === "subscription-cli" || !isLocalModelEndpoint(config.baseUrl))
      )
        return local;
      if (!config.enabled) return yield* new TessDreamError({ code: "unavailable" });
      const prompt = dreamModelUserPrompt(input.memories);
      if (config.providerMode === "subscription-cli") {
        if (
          Option.isNone(subscriptionOption) ||
          !config.subscriptionProviderInstanceId.trim() ||
          !config.subscriptionModel.trim()
        )
          return yield* new TessDreamError({ code: "unavailable" });
        const subscription = subscriptionOption.value;
        const sessionId = `tess-dream-${input.leaseId}`;
        const chunks = yield* subscription
          .streamTurn({
            sessionId,
            providerInstanceId: config.subscriptionProviderInstanceId.trim(),
            model: config.subscriptionModel.trim(),
            systemPrompt: DREAM_MODEL_SYSTEM_PROMPT,
            tools: [],
            mcpServers: [],
            background: true,
            text: `${prompt}\n\nLimit the response to ${input.outputTokens} tokens.`,
          })
          .pipe(
            Stream.take(1024),
            Stream.runCollect,
            Effect.timeout(Duration.minutes(2)),
            Effect.ensuring(subscription.closeSession(sessionId).pipe(Effect.ignore)),
            Effect.option,
          );
        if (Option.isNone(chunks)) return yield* new TessDreamError({ code: "unavailable" });
        const output = Array.from(chunks.value)
          .flatMap((chunk) => (chunk.type === "text_delta" ? [chunk.text] : []))
          .join("");
        if (Buffer.byteLength(output) > input.outputTokens * 16)
          return yield* new TessDreamError({ code: "unavailable" });
        const parsed = yield* Effect.try({
          try: () => parseDreamModelProposals(output, input.memories),
          catch: () => new TessDreamError({ code: "unavailable" }),
        });
        return {
          proposals: parsed,
          model: `subscription-cli:${config.subscriptionModel.trim()}`,
          remote: true,
        };
      }
      if (
        Option.isNone(secretResolverOption) ||
        Option.isNone(modelClientOption) ||
        !config.baseUrl.trim() ||
        !config.model.trim()
      )
        return yield* new TessDreamError({ code: "unavailable" });
      const apiKey = config.apiKey
        ? yield* requireSettingsSecret(secretResolverOption.value, config.apiKey).pipe(
            Effect.orElseSucceed(() => ""),
          )
        : "";
      const chunks = yield* modelClientOption.value
        .streamChat({
          providerMode: config.providerMode,
          baseUrl: config.baseUrl,
          apiKey,
          model: config.model.trim(),
          systemPrompt: DREAM_MODEL_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt }],
          tools: [],
          maxTokens: input.outputTokens,
        })
        .pipe(
          Stream.take(1024),
          Stream.runCollect,
          Effect.timeout(Duration.minutes(2)),
          Effect.option,
        );
      if (Option.isNone(chunks)) return yield* new TessDreamError({ code: "unavailable" });
      const output = Array.from(chunks.value)
        .flatMap((chunk) => (chunk.type === "text_delta" ? [chunk.text] : []))
        .join("");
      if (Buffer.byteLength(output) > input.outputTokens * 16)
        return yield* new TessDreamError({ code: "unavailable" });
      const parsed = yield* Effect.try({
        try: () => parseDreamModelProposals(output, input.memories),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(parsed)) return yield* new TessDreamError({ code: "unavailable" });
      return {
        proposals: parsed.value,
        model: `${config.providerMode}:${config.model.trim()}`,
        remote: !isLocalModelEndpoint(config.baseUrl),
      };
    });

    const run = Effect.fn("TessDreamService.run")(function* (input?: { force?: boolean }) {
      const force = input?.force ?? false;
      const state = yield* control;
      if (!state.settings.enabled) return skipped("disabled");
      if (state.status === "running") return skipped("already_running");
      const memories = yield* kernel
        .run((stores) => stores.memory.listAll(100, false))
        .pipe(Effect.mapError(unavailable));
      if (memories.length === 0) return skipped("no_memories");
      const now = yield* Clock.currentTimeMillis;
      if (
        state.lastStarted !== null &&
        now - state.lastStarted < state.settings.intervalMs &&
        !force
      )
        return skipped("rate_limited");
      const idle = yield* idleEvidence(force, state.settings.idleMs);
      if (idle.machineIdleMs < state.settings.idleMs || idle.sessionIdleMs < state.settings.idleMs)
        return skipped("not_idle");
      const excerpts = new Map<string, string>();
      if (Option.isSome(archivesOption)) {
        const archive = archivesOption.value;
        const sessions = yield* archive.list.pipe(Effect.orElseSucceed(() => []));
        const wanted = new Set(memories.map((memory) => memory.provenance));
        for (const session of sessions.slice(0, 3)) {
          const record = yield* archive.read(session.sessionId).pipe(Effect.option);
          if (Option.isNone(record)) continue;
          for (const trace of record.value.traces.slice(-100)) {
            const key = `turn:${trace.meta.run_id}`;
            if (!wanted.has(key) || excerpts.has(key)) continue;
            const message = trace.messages.find((candidate) => candidate.role === "user");
            if (message) excerpts.set(key, scrubTessText(message.content).slice(0, 1000));
          }
        }
      }
      const dreamInput = memories.map((memory) => {
        const sourceExcerpt = excerpts.get(memory.provenance);
        return {
          id: memory.id,
          text: memory.text,
          kind: memory.kind,
          scope: memory.scope,
          subject: memory.subject,
          layer: memory.layer,
          confidence: memory.confidence,
          pinned: memory.pinned,
          created: memory.created,
          supersededBy: memory.supersededBy,
          archived: memory.archived,
          provenance: memory.provenance,
          ...(sourceExcerpt !== undefined ? { sourceExcerpt } : {}),
        };
      });
      const aliases = yield* kernel
        .run((stores) => stores.personal.listAliases())
        .pipe(Effect.mapError(unavailable));
      const dreamInputJson = yield* encodeUnknownJson(dreamInput).pipe(
        Effect.mapError(unavailable),
      );
      const inputBytes = Math.max(
        Buffer.byteLength(dreamInputJson),
        Buffer.byteLength(DREAM_MODEL_SYSTEM_PROMPT) +
          Buffer.byteLength(dreamModelUserPrompt(dreamInput)),
      );
      if (state.usedInputBytes + inputBytes > state.settings.dailyInputBytes)
        return skipped("daily_input_budget_exhausted");

      const reservation = yield* kernel
        .run((stores) =>
          stores.dreamControl.claim({
            inputBytes,
            model: state.settings.allowRemote ? "remote-or-local-dream" : LOCAL_DREAM_MODEL,
            remote: state.settings.allowRemote,
            machineIdleMs: idle.machineIdleMs,
            sessionIdleMs: idle.sessionIdleMs,
          }),
        )
        .pipe(Effect.mapError(conflict));
      const cancelDeferred = yield* Deferred.make<void>();
      const cancelledRef = yield* Ref.make(false);
      const active: ActiveDream = {
        leaseId: reservation.id,
        cancel: cancelDeferred,
        cancelled: cancelledRef,
      };
      yield* Ref.set(activeRef, active);
      const outcomeRef = yield* Ref.make<"completed" | "failed" | "cancelled">("failed");
      const modelRef = yield* Ref.make<string | null>(null);

      const work = Effect.gen(function* () {
        const currentSettings = (yield* control).settings;
        if (
          !currentSettings.enabled ||
          (state.settings.allowRemote && !currentSettings.allowRemote)
        ) {
          yield* Ref.set(outcomeRef, "cancelled");
          return {
            status: "cancelled" as const,
            reason: "conditions_changed",
            dreamId: null,
            proposals: 0,
            model: null,
          } satisfies TessDreamRunResult;
        }
        const planned = yield* planWithModel({
          memories: dreamInput,
          aliases,
          outputTokens: reservation.outputTokens,
          allowRemote: state.settings.allowRemote,
          now,
          leaseId: reservation.id,
        });
        yield* Ref.set(modelRef, planned.model);
        const currentControl = yield* control;
        const freshIdle = yield* idleEvidence(force, currentControl.settings.idleMs);
        if (
          !currentControl.settings.enabled ||
          (!currentControl.settings.allowRemote && planned.remote) ||
          freshIdle.machineIdleMs < currentControl.settings.idleMs ||
          freshIdle.sessionIdleMs < currentControl.settings.idleMs
        ) {
          yield* Ref.set(outcomeRef, "cancelled");
          return {
            status: "cancelled" as const,
            reason: "conditions_changed",
            dreamId: null,
            proposals: 0,
            model: planned.model,
          } satisfies TessDreamRunResult;
        }
        const proposals = planned.proposals.slice(
          0,
          Math.max(1, Math.min(20, reservation.outputTokens)),
        );
        const dreamId =
          proposals.length === 0
            ? null
            : yield* kernel
                .run((stores) => stores.dreams.propose(planned.model, proposals))
                .pipe(Effect.mapError(conflict));
        yield* Ref.set(outcomeRef, "completed");
        return {
          status: "completed" as const,
          reason: null,
          dreamId,
          proposals: dreamId === null ? 0 : proposals.length,
          model: planned.model,
        } satisfies TessDreamRunResult;
      });

      const cancellation = Deferred.await(cancelDeferred).pipe(
        Effect.as({
          status: "cancelled" as const,
          reason: "cancelled",
          dreamId: null,
          proposals: 0,
          model: LOCAL_DREAM_MODEL,
        } satisfies TessDreamRunResult),
      );

      return yield* Effect.raceFirst(work, cancellation).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Ref.update(activeRef, (current) =>
              current?.leaseId === reservation.id ? null : current,
            );
            const cancelled = yield* Ref.get(cancelledRef);
            const outcome = yield* Ref.get(outcomeRef);
            const model = yield* Ref.get(modelRef);
            yield* kernel
              .run((stores) =>
                stores.dreamControl.finish(
                  reservation.id,
                  cancelled ? "cancelled" : outcome,
                  model ?? undefined,
                ),
              )
              .pipe(Effect.ignore);
            yield* publish;
          }),
        ),
      );
    });

    const cancel = Effect.fn("TessDreamService.cancel")(function* () {
      const leaseCancelled = yield* kernel
        .run((stores) => stores.dreamControl.cancel())
        .pipe(Effect.mapError(unavailable));
      const active = yield* Ref.get(activeRef);
      if (active !== null) {
        yield* Ref.set(active.cancelled, true);
        yield* Deferred.succeed(active.cancel, undefined);
      }
      yield* publish;
      return { cancelled: leaseCancelled || active !== null };
    });

    const act = Effect.fn("TessDreamService.act")(function* (action: TessDreamAction) {
      if (action.type === "run") {
        yield* run({ force: action.force });
        return;
      }
      if (action.type === "cancel") {
        yield* cancel();
        return;
      }
      yield* kernel
        .run((stores) => {
          if (action.type === "accept") stores.dreams.accept(action.changeId);
          else if (action.type === "reject") stores.dreams.reject(action.changeId);
          else stores.dreams.rollback(action.dreamId);
        })
        .pipe(Effect.mapError(conflict));
      if (action.type === "accept" || action.type === "rollback") yield* memory.notifyDreamChanged;
      yield* publish;
    });

    if (
      Option.isSome(archivesOption) &&
      typeof archivesOption.value.registerPreCompactHook === "function"
    ) {
      yield* archivesOption.value.registerPreCompactHook((record) =>
        Effect.gen(function* () {
          const existing = yield* kernel.run((stores) =>
            stores.memory.exportAll({ limit: 10_000 }),
          );
          const alreadyRead = existing.some(
            (memory) => memory.provenance === `session:${record.sessionId}:episodes`,
          );
          if (!alreadyRead) {
            const sourceMessages = record.traces.some((trace) => trace.meta.quarantined === true)
              ? []
              : record.messages;
            const episodes: string[] = [];
            for (let index = 0; index < sourceMessages.length - 1; index += 1) {
              const user = sourceMessages[index];
              const assistant = sourceMessages[index + 1];
              if (user?.role !== "user" || assistant?.role !== "assistant") continue;
              episodes.push(
                `Said: ${user.content.replace(/\s+/g, " ").trim().slice(0, 500)} -> Tess: ${assistant.content.replace(/\s+/g, " ").trim().slice(0, 500)}`,
              );
            }
            if (episodes.length > 0) {
              const episodeText = episodes.slice(-40).join("\n").slice(0, 12_000);
              yield* kernel.run((stores) =>
                stores.memory.remember({
                  kind: "episodic",
                  text: episodeText,
                  scope: "user",
                  provenance: `session:${record.sessionId}:episodes`,
                  subject: "owner",
                }),
              );
            }
          }
          const memories = yield* kernel.run((stores) => stores.memory.listAll(100, false));
          const aliases = yield* kernel.run((stores) => stores.personal.listAliases());
          const proposals = planDream({
            memories,
            aliases,
            now: Date.parse(record.updatedAt) || 0,
          });
          if (proposals.length > 0) {
            yield* kernel.run((stores) => stores.dreams.propose(LOCAL_DREAM_MODEL, proposals));
          }
          // The mind dreams over the session's turns before the raw log is replaced. A failed
          // dream holds compaction back for a few retries, never forever.
          if (Option.isSome(mindOption)) {
            const dreamt = yield* mindOption.value.dream({});
            if (dreamt.status === "failed" && (record.dreamAttempts ?? 0) < 3)
              return yield* new TessSessionArchiveError({
                code: "operation_failed",
                detail: "Tess's mind could not dream this session yet.",
              });
          }
        }).pipe(
          Effect.mapError(
            (cause) =>
              new TessSessionArchiveError({
                code: "operation_failed",
                detail: "The pre-compaction dream could not read this session.",
                cause,
              }),
          ),
        ),
      );
    }

    yield* Effect.forever(
      Effect.sleep(Duration.seconds(30)).pipe(Effect.andThen(run().pipe(Effect.ignore))),
    ).pipe(Effect.forkScoped);

    return TessDreamService.of({
      list,
      get,
      act,
      control,
      setSettings,
      run,
      cancel,
      events: Stream.merge(
        Stream.fromPubSub(events),
        memory.events.pipe(Stream.map(() => ({ type: "dream_changed" as const }))),
      ),
    });
  }),
);
