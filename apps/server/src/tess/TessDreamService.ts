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
import { TessMemoryService } from "./TessMemoryService.ts";
import { TessModelClient } from "./TessModelClient.ts";
import { TessSessionLifecycle } from "./TessSessionLifecycle.ts";

const LOCAL_DREAM_MODEL = "local-rule-based-v1";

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
    const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const secretResolverOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
    const modelClientOption = yield* Effect.serviceOption(TessModelClient);
    const powerOption = yield* Effect.serviceOption(HostPowerMonitor);
    const policyOption = yield* Effect.serviceOption(BackgroundPolicy);
    const events = yield* PubSub.unbounded<TessDreamEvent>();
    const activeRef = yield* Ref.make<ActiveDream | null>(null);
    const unavailable = () => new TessDreamError({ code: "unavailable" });
    const conflict = () => new TessDreamError({ code: "conflict_or_missing" });
    const publish = PubSub.publish(events, { type: "dream_changed" }).pipe(Effect.ignore);
    const list = kernel
      .run((stores) => stores.dreams.listRuns())
      .pipe(Effect.mapError(unavailable));
    const control = kernel
      .run((stores) => stores.dreamControl.get())
      .pipe(Effect.mapError(unavailable));
    const setSettings = Effect.fn("TessDreamService.setSettings")(function* (
      settings: TessDreamSettings,
    ) {
      const state = yield* kernel
        .run((stores) => stores.dreamControl.update(settings))
        .pipe(Effect.mapError(unavailable));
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
      const machineIdleMs = !hostPolicyAllows
        ? 0
        : power?.idleSeconds != null
          ? Math.max(0, power.idleSeconds * 1000)
          : power?.idle === true
            ? Number.MAX_SAFE_INTEGER
            : 0;
      const session = Option.isSome(lifecycleOption)
        ? yield* lifecycleOption.value.status().pipe(Effect.orElseSucceed(() => null))
        : null;
      return { machineIdleMs, sessionIdleMs: session?.idleMs ?? 0 };
    });

    const planWithModel = Effect.fn("TessDreamService.planWithModel")(function* (input: {
      readonly memories: ReadonlyArray<DreamPlannerMemory>;
      readonly aliases: ReadonlyArray<DreamPlannerAlias>;
      readonly outputTokens: number;
      readonly allowRemote: boolean;
      readonly now: number;
    }): Effect.Effect<{
      readonly proposals: ReturnType<typeof planDream>;
      readonly model: string;
    }> {
      const local = {
        proposals: planDream({ memories: input.memories, aliases: input.aliases, now: input.now }),
        model: LOCAL_DREAM_MODEL,
      };
      if (
        !input.allowRemote ||
        Option.isNone(settingsOption) ||
        Option.isNone(secretResolverOption) ||
        Option.isNone(modelClientOption)
      )
        return local;
      const settings = yield* settingsOption.value.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) return local;
      const config = settings.value.tessRuntime;
      if (
        config.providerMode === "subscription-cli" ||
        !config.enabled ||
        config.baseUrl.trim().length === 0 ||
        config.model.trim().length === 0
      )
        return local;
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
          model: config.fastModel.trim() || config.model,
          systemPrompt: DREAM_MODEL_SYSTEM_PROMPT,
          messages: [{ role: "user", content: dreamModelUserPrompt(input.memories) }],
          tools: [],
          maxTokens: input.outputTokens,
        })
        .pipe(Stream.runCollect, Effect.option);
      if (Option.isNone(chunks)) return local;
      const output = Array.from(chunks.value)
        .flatMap((chunk) => (chunk.type === "text_delta" ? [chunk.text] : []))
        .join("");
      const parsed = yield* Effect.try({
        try: () => parseDreamModelProposals(output, input.memories),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(parsed) || parsed.value.length === 0) return local;
      return {
        proposals: parsed.value,
        model: `${config.providerMode}:${config.fastModel.trim() || config.model}`,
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
      const dreamInput = memories.map((memory) => ({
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
      }));
      const aliases = yield* kernel
        .run((stores) => stores.personal.listAliases())
        .pipe(Effect.mapError(unavailable));
      const inputBytes = Buffer.byteLength(JSON.stringify(dreamInput));
      if (state.usedInputBytes + inputBytes > state.settings.dailyInputBytes)
        return skipped("daily_input_budget_exhausted");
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
        const planned = yield* planWithModel({
          memories: dreamInput,
          aliases,
          outputTokens: reservation.outputTokens,
          allowRemote: state.settings.allowRemote,
          now,
        });
        yield* Ref.set(modelRef, planned.model);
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
      yield* publish;
    });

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
