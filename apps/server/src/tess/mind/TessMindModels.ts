// oxlint-disable effecttsgo/node-builtin-import -- a stable hash for per-role session ids; no Effect API is needed for it.
import * as NodeCrypto from "node:crypto";

import {
  foldProviderInstanceId,
  TESS_MIND_JUDGE_MODEL,
  TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
  type TessMindRole,
  type TessMindRoleConfig,
  type TessMindRoles,
  type TessRuntimeConfig,
} from "@t3tools/contracts";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { requireSettingsSecret } from "../../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TessBrainService from "../TessBrainService.ts";
import { TessModelClient, type TessModelStreamChunk } from "../TessModelClient.ts";
import { TessSubscriptionAdapter } from "../TessSubscriptionAdapter.ts";

const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:18431/v1";

const TERRA = {
  providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
  model: TESS_MIND_TERRA_MODEL,
};
const MIND_ROLE_ORDER = ["dream", "scout", "researcher", "reviewer", "judge"] as const;

const JUDGE = {
  providerInstanceId: TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
  model: TESS_MIND_JUDGE_MODEL,
};

const defaultRoleConfig = (role: TessMindRole): TessMindRoleConfig => ({
  role,
  backend: "subscription",
  ...(role === "judge" ? JUDGE : TERRA),
  localBaseUrl: role === "judge" ? "http://127.0.0.1:18432/v1" : DEFAULT_LOCAL_BASE_URL,
  localModel: "",
});

/**
 * Frontier roles on the owner's subscriptions, with loopback models as the last resort. The working
 * roles default to Terra and the judge to Muse Ember; Devin's SWE tier remains available as an
 * explicit pick.
 */
export const defaultRoles = (): TessMindRoles => ({
  revision: 0,
  roles: MIND_ROLE_ORDER.map(defaultRoleConfig),
});

/**
 * Stored role overrides can still name a provider instance id that folded into a native driver.
 * Resolving it here keeps a pinned judge or reviewer working after the rename.
 */
export const foldRoleProviderInstanceIds = (
  roles: ReadonlyArray<TessMindRoleConfig>,
): TessMindRoleConfig[] =>
  roles.map((role) => {
    if (role.providerInstanceId === undefined) return role;
    const providerInstanceId = foldProviderInstanceId(role.providerInstanceId);
    return providerInstanceId === role.providerInstanceId ? role : { ...role, providerInstanceId };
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

const isBuiltInJudge = (role: TessMindRoleConfig | undefined): boolean => {
  const builtIn = defaultRoleConfig("judge");
  return (
    role !== undefined &&
    role.backend === builtIn.backend &&
    role.providerInstanceId === builtIn.providerInstanceId &&
    role.model === builtIn.model &&
    role.localBaseUrl === builtIn.localBaseUrl &&
    role.localModel === builtIn.localModel
  );
};

/**
 * A save keeps the built-in judge when it is still the untouched default on both sides. A judge
 * the person saves themselves still has to obey the rule.
 */
export function judgeFamilyConflictOnSave(
  next: ReadonlyArray<TessMindRoleConfig>,
  current: ReadonlyArray<TessMindRoleConfig>,
  options?: { readonly judgeExplicitlySaved?: boolean },
): string | null {
  const currentJudge = current.find((role) => role.role === "judge");
  const nextJudge = next.find((role) => role.role === "judge");
  if (
    options?.judgeExplicitlySaved !== true &&
    isBuiltInJudge(currentJudge) &&
    isBuiltInJudge(nextJudge)
  )
    return null;
  return judgeFamilyConflict(next);
}

const runtimeRoleByMindRole = {
  dream: "dreaming",
  scout: "selfImprovementScout",
  researcher: "selfImprovementResearcher",
  reviewer: "selfImprovementReviewer",
  judge: "evalJudge",
} as const;

/**
 * Projects the runtime's sparse role overrides into the Personality contract. A cleared override
 * is backend `brain`; an explicit override is the role's own subscription provider and model.
 */
export function rolesFromRuntimeConfig(config: TessRuntimeConfig): TessMindRoles {
  return {
    revision: 0,
    roles: MIND_ROLE_ORDER.map((role) => {
      const fallback = defaultRoleConfig(role);
      const override = config.roleModels[runtimeRoleByMindRole[role]];
      if (override === null) return { ...fallback, backend: "brain" as const };
      return {
        ...fallback,
        backend: "subscription" as const,
        providerInstanceId: override.instanceId,
        model: override.model,
      };
    }),
  };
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

/** Runs one mind role on its configured backend. Backend choice is strict: no cross-tier fallback.
 * Unavailable roles return null for deterministic handling. Roles never get tools.
 */
export const makeRoleCaller = Effect.gen(function* () {
  const brainOption = yield* Effect.serviceOption(TessBrainService.TessBrainService);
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
    const localModel = config.localModel.trim();
    if (Option.isNone(clientOption) || !isLoopback(config.localBaseUrl) || !localModel) return null;
    const started = performance.now();
    const text = yield* collectText(
      clientOption.value.streamChat({
        providerMode: "openai-compatible",
        baseUrl: config.localBaseUrl,
        disableOffload: true,
        apiKey: "",
        model: localModel,
        systemPrompt: system,
        messages: [{ role: "user", content: user }],
        tools: [],
        maxTokens,
      }),
    ).pipe(Effect.option);
    if (Option.isNone(text) || !text.value.trim()) return null;
    return {
      text: text.value,
      model: `local:${localModel}`,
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
        mcpServers: [],
        background: true,
        text: user,
      }),
    ).pipe(
      Effect.option,
      Effect.ensuring(subscriptionOption.value.closeSession(sessionId).pipe(Effect.ignore)),
    );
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
    const configured = resolveTessEnvironmentSettings(settings.value).tessRuntime;
    const resolved = yield* Option.isSome(brainOption)
      ? brainOption.value.resolveConfig(configured).pipe(Effect.option)
      : Effect.succeedSome(configured);
    if (Option.isNone(resolved)) return null;
    const config = resolved.value;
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
          mcpServers: [],
          background: true,
          text: user,
        }),
      ).pipe(
        Effect.option,
        Effect.ensuring(subscriptionOption.value.closeSession(sessionId).pipe(Effect.ignore)),
      );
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
      if (input.config.backend === "local")
        return yield* viaLocal(input.config, input.system, input.user, input.maxTokens);
      if (!input.allowRemote) return null;
      if (input.config.backend === "subscription")
        return yield* viaSubscription(input.config, input.system, input.user);
      return yield* viaBrain(input.config.role, input.system, input.user, input.maxTokens);
    });
});
