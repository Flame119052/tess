// @effect-diagnostics nodeBuiltinImport:off -- a stable hash for per-role session ids; no Effect API is needed for it.
import * as NodeCrypto from "node:crypto";

import type { TessMindRole, TessMindRoleConfig, TessMindRoles } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { TessModelClient, type TessModelStreamChunk } from "../TessModelClient.ts";
import { TessSubscriptionAdapter } from "../TessSubscriptionAdapter.ts";

const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:18431/v1";

const TERRA = { providerInstanceId: "codex", model: "gpt-6.1-terra" };
const SWE = { providerInstanceId: "acpRegistry_devin", model: "swe-2-1-medium" };

/**
 * Frontier roles on the owner's subscriptions, with loopback models as the last resort. The judge
 * is a different family from every role it grades, in both tiers (SWE-2.1 vs Terra, Llama vs Qwen).
 */
export const defaultRoles = (): TessMindRoles => ({
  revision: 0,
  roles: (["dream", "scout", "researcher", "reviewer", "judge"] as const).map((role) => ({
    role,
    backend: "subscription",
    ...(role === "judge" ? SWE : TERRA),
    localBaseUrl: role === "judge" ? "http://127.0.0.1:18432/v1" : DEFAULT_LOCAL_BASE_URL,
    localModel: "",
  })),
});

/** Why a role list breaks the judge rule, or null when the judge's family is its own. */
export function judgeFamilyConflict(roles: ReadonlyArray<TessMindRoleConfig>): string | null {
  const judge = roles.find((r) => r.role === "judge");
  if (!judge || judge.backend === "off") return null;
  const family = (r: TessMindRoleConfig) =>
    r.backend === "subscription"
      ? `sub:${r.providerInstanceId ?? ""}/${r.model ?? ""}`
      : r.backend === "local"
        ? `local:${r.localBaseUrl}/${r.localModel}`
        : "brain";
  const clash = roles.find(
    (r) => r.role !== "judge" && r.backend !== "off" && family(r) === family(judge),
  );
  return clash ? `The judge must not be the same model as the ${clash.role} role it grades.` : null;
}

export interface RoleCompletion {
  readonly text: string;
  readonly model: string;
  readonly backend: "brain-http" | "brain-subscription" | "local";
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly ms: number;
}

const isLoopback = (url: string) =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(url.trim());
const estimateTokens = (s: string) => Math.ceil(s.length / 4);
const collectText = <E, R>(stream: Stream.Stream<TessModelStreamChunk, E, R>) =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) =>
      Array.from(chunks)
        .flatMap((c) => (c.type === "text_delta" ? [c.text] : []))
        .join(""),
    ),
  );

/**
 * Runs one mind role (dream, scout, researcher, reviewer, judge) on the configured backend.
 * `brain` reuses Tess's own brain: the HTTP endpoint or the owner's subscription CLI, which is how
 * the free OpenCode models run. Any failure falls back to the role's loopback model; when that is
 * also unavailable the caller gets null and uses its deterministic path. Roles never get tools.
 */
export const makeRoleCaller = Effect.gen(function* () {
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const secretsOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const clientOption = yield* Effect.serviceOption(TessModelClient);
  const subscriptionOption = yield* Effect.serviceOption(TessSubscriptionAdapter);

  const viaLocal = Effect.fn("TessMindModels.viaLocal")(function* (
    config: TessMindRoleConfig,
    system: string,
    user: string,
    maxTokens: number,
  ) {
    if (Option.isNone(clientOption) || !isLoopback(config.localBaseUrl)) return null;
    const started = performance.now();
    const text = yield* collectText(
      clientOption.value.streamChat({
        providerMode: "openai-compatible",
        baseUrl: config.localBaseUrl,
        apiKey: "",
        model: config.localModel || "default",
        systemPrompt: system,
        messages: [{ role: "user", content: user }],
        tools: [],
        maxTokens,
      }),
    ).pipe(Effect.option);
    if (Option.isNone(text) || !text.value.trim()) return null;
    return {
      text: text.value,
      model: `local:${config.localModel || config.localBaseUrl}`,
      backend: "local",
      inputTokens: estimateTokens(system + user),
      outputTokens: estimateTokens(text.value),
      ms: performance.now() - started,
    } satisfies RoleCompletion;
  });

  const viaSubscription = Effect.fn("TessMindModels.viaSubscription")(function* (
    config: TessMindRoleConfig,
    system: string,
    user: string,
  ) {
    const instance = config.providerInstanceId?.trim();
    const model = config.model?.trim();
    if (Option.isNone(subscriptionOption) || !instance || !model) return null;
    const started = performance.now();
    const sessionId = `tess-mind-${config.role}-${NodeCrypto.createHash("sha256").update(system).digest("hex").slice(0, 10)}`;
    const text = yield* collectText(
      subscriptionOption.value.streamTurn({
        sessionId,
        providerInstanceId: instance,
        model,
        systemPrompt: system,
        tools: [],
        text: user,
      }),
    ).pipe(Effect.option);
    yield* subscriptionOption.value.closeSession(sessionId).pipe(Effect.ignore);
    if (Option.isNone(text) || !text.value.trim()) return null;
    return {
      text: text.value,
      model: `${instance}/${model}`,
      backend: "brain-subscription",
      inputTokens: estimateTokens(system + user),
      outputTokens: estimateTokens(text.value),
      ms: performance.now() - started,
    } satisfies RoleCompletion;
  });

  const viaBrain = Effect.fn("TessMindModels.viaBrain")(function* (
    role: TessMindRole,
    system: string,
    user: string,
    maxTokens: number,
  ) {
    if (Option.isNone(settingsOption)) return null;
    const settings = yield* settingsOption.value.getSettings.pipe(Effect.option);
    if (Option.isNone(settings)) return null;
    const config = settings.value.tessRuntime;
    const started = performance.now();
    if (config.providerMode === "subscription-cli") {
      const model = config.subscriptionModel.trim() || config.model.trim();
      if (Option.isNone(subscriptionOption) || !config.subscriptionProviderInstanceId || !model)
        return null;
      // One warm session per role and prompt, so roles never share conversation state.
      const sessionId = `tess-mind-${role}-${NodeCrypto.createHash("sha256").update(system).digest("hex").slice(0, 10)}`;
      const text = yield* collectText(
        subscriptionOption.value.streamTurn({
          sessionId,
          providerInstanceId: config.subscriptionProviderInstanceId,
          model,
          systemPrompt: system,
          tools: [],
          text: user,
        }),
      ).pipe(Effect.option);
      // A role is single-shot: close the session so the next call cannot see this one.
      yield* subscriptionOption.value.closeSession(sessionId).pipe(Effect.ignore);
      if (Option.isNone(text) || !text.value.trim()) return null;
      return {
        text: text.value,
        model: `${config.subscriptionProviderInstanceId}/${model}`,
        backend: "brain-subscription",
        inputTokens: estimateTokens(system + user),
        outputTokens: estimateTokens(text.value),
        ms: performance.now() - started,
      } satisfies RoleCompletion;
    }
    if (Option.isNone(clientOption) || !config.baseUrl.trim()) return null;
    const model = config.fastModel.trim() || config.model.trim();
    if (!model) return null;
    const apiKey =
      config.apiKey && Option.isSome(secretsOption)
        ? yield* requireSettingsSecret(secretsOption.value, config.apiKey).pipe(
            Effect.orElseSucceed(() => ""),
          )
        : "";
    const text = yield* collectText(
      clientOption.value.streamChat({
        providerMode: config.providerMode,
        baseUrl: config.baseUrl,
        apiKey,
        model,
        systemPrompt: system,
        messages: [{ role: "user", content: user }],
        tools: [],
        maxTokens,
      }),
    ).pipe(Effect.option);
    if (Option.isNone(text) || !text.value.trim()) return null;
    return {
      text: text.value,
      model,
      backend: "brain-http",
      inputTokens: estimateTokens(system + user),
      outputTokens: estimateTokens(text.value),
      ms: performance.now() - started,
    } satisfies RoleCompletion;
  });

  return (input: {
    readonly config: TessMindRoleConfig;
    readonly system: string;
    readonly user: string;
    readonly maxTokens: number;
    /** False when the input must stay on this Mac (e.g. remote dreaming is switched off). */
    readonly allowRemote: boolean;
  }): Effect.Effect<RoleCompletion | null> =>
    Effect.gen(function* () {
      if (input.config.backend === "off") return null;
      if (input.config.backend === "subscription" && input.allowRemote) {
        const sub = yield* viaSubscription(input.config, input.system, input.user);
        if (sub) return sub;
      }
      if (input.config.backend === "brain" && input.allowRemote) {
        const brain = yield* viaBrain(input.config.role, input.system, input.user, input.maxTokens);
        if (brain) return brain;
      }
      return yield* viaLocal(input.config, input.system, input.user, input.maxTokens);
    });
});
