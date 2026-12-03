import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  zcodeIsUsageLimitError,
  zcodePromptFailure,
  zcodeRuntimeModeForSessionMode,
  zcodeSessionModeForPolicy,
} from "./adapter.ts";
import { zcodeServerArgsForCommand, zcodeAcpEnvironment } from "./acpSupport.ts";
import { zcodeAuthFromCredentialMetadata } from "./status.ts";
import { ZCodeSettings } from "../settings.ts";
import {
  canonicalizeZCodeStartPlanModelValue,
  makeZCodeLearnedModelStore,
  normalizeZCodeLiveConfiguration,
  zcodeProviderModels,
} from "./zcodeLiveModels.ts";

const testSettings = Schema.decodeSync(ZCodeSettings)({});

describe("ZCodeDriver support", () => {
  it("uses the server subcommand only for the unified zcode-acp CLI", () => {
    assert.deepEqual(zcodeServerArgsForCommand("/usr/local/bin/zcode-acp"), ["server"]);
    assert.deepEqual(zcodeServerArgsForCommand("/usr/local/bin/zcode-acp-server"), []);
    assert.deepEqual(
      zcodeServerArgsForCommand("/home/me/.t3/tools/zcode-acp/zcode-acp-startplan"),
      [],
    );
  });

  it("defaults to the installed Start Plan catalog and automatic launcher discovery", () => {
    assert.equal(testSettings.binaryPath, "");
    assert.equal(testSettings.defaultModel, "GLM-5.3-Flash");
    assert.deepEqual(
      zcodeProviderModels([], undefined)
        .filter((model) => !model.isCustom)
        .map((model) => model.slug),
      [
        "builtin:zai-start-plan\\GLM-5.3-Flash",
        "builtin:zai-start-plan\\GLM-5.2",
        "builtin:zai-start-plan\\GLM-5-Turbo",
      ],
    );
  });

  it("always pins the Start Plan provider, model, edit mode, and Node runtime", () => {
    const env = zcodeAcpEnvironment({ defaultModel: "GLM-5.3" }, { PATH: "/bin" });
    assert.equal(env.ZCODE_PROVIDER, "builtin:zai-start-plan");
    assert.equal(env.ZCODE_MODEL, "GLM-5.3");
    assert.equal(env.ZCODE_ACP_MODE, "edit");
    assert.isString(env.ZCODE_NODE);
    assert.include(env.PATH, "/bin");
  });

  it("classifies Z.ai 1302 and quota errors as usage limits", () => {
    const error = new EffectAcpErrors.AcpRequestError({
      code: 1302,
      errorMessage: "[1302] rate limited",
    });
    assert.isTrue(zcodeIsUsageLimitError(error));
    assert.equal(zcodePromptFailure(error).class, "usage_limit");
    assert.equal(zcodePromptFailure(error).retryable, false);
  });

  it("maps T3 runtime policy onto conservative ZCode permission modes", () => {
    assert.equal(
      zcodeSessionModeForPolicy({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: null,
      }),
      "plan",
    );
    assert.equal(
      zcodeSessionModeForPolicy({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        cwd: null,
      }),
      "edit",
    );
    assert.equal(
      zcodeSessionModeForPolicy({ runtimeMode: "auto", interactionMode: "default", cwd: null }),
      "build",
    );
    assert.equal(
      zcodeSessionModeForPolicy({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      }),
      "yolo",
    );
    assert.equal(zcodeRuntimeModeForSessionMode("guarded"), "auto");
  });

  it("detects sign-in only from credential key shapes", () => {
    assert.deepEqual(
      zcodeAuthFromCredentialMetadata({
        credentialKeys: ["zcodejwttoken"],
        hasConfigApiKey: false,
      }),
      {
        status: "authenticated",
        type: "oauth",
        label: "ZCode account",
      },
    );
    assert.equal(
      zcodeAuthFromCredentialMetadata({ credentialKeys: [], hasConfigApiKey: false }).status,
      "unauthenticated",
    );
  });

  it("canonicalizes only Start Plan registry ids and filters coding-plan models", () => {
    assert.deepEqual(canonicalizeZCodeStartPlanModelValue("account:zai-start-plan\\GLM-5.4"), {
      slug: "builtin:zai-start-plan\\GLM-5.4",
      modelId: "GLM-5.4",
    });
    assert.isUndefined(canonicalizeZCodeStartPlanModelValue("builtin:zai-coding-plan\\GLM-5.4"));
    assert.isUndefined(canonicalizeZCodeStartPlanModelValue("builtin:zai-glm-lite\\GLM-5.4"));

    const live = normalizeZCodeLiveConfiguration(
      [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "account:zai-start-plan\\GLM-5.4",
          options: [
            { value: "account:zai-start-plan\\GLM-5.4", name: "GLM-5.4" },
            { value: "account:zai-start-plan\\GLM-9", name: "GLM-9" },
            { value: "builtin:zai-coding-plan\\GLM-5.4", name: "Coding plan" },
            { value: "builtin:zai-start-plan\\GLM-5.4", name: "Duplicate" },
          ],
        },
        {
          id: "thought",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "max",
          options: [
            { value: "low", name: "Low" },
            { value: "max", name: "Max" },
          ],
        },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "edit",
          options: [{ value: "edit", name: "Edit" }],
        },
      ],
      undefined,
    );
    assert.deepEqual(
      live.models.map((model) => model.slug),
      ["builtin:zai-start-plan\\GLM-5.4", "builtin:zai-start-plan\\GLM-9"],
    );
    assert.equal(live.currentModelId, "builtin:zai-start-plan\\GLM-5.4");
    assert.deepEqual(live.modelOptionIds, ["thought"]);

    const models = zcodeProviderModels([], {
      catalog: live.models.map((model) => model.slug),
      models: new Map(
        live.models.map((model) => [
          model.slug,
          { ...model, optionDescriptors: live.optionDescriptors },
        ]),
      ),
      sharedOptionDescriptors: [],
    });
    assert.include(
      models.map((model) => model.slug),
      "builtin:zai-start-plan\\GLM-9",
    );
    assert.notInclude(
      models.map((model) => model.slug),
      "builtin:zai-coding-plan\\GLM-5.4",
    );
    assert.deepEqual(
      models.filter((model) => !model.isCustom).map((model) => model.slug),
      ["builtin:zai-start-plan\\GLM-5.4", "builtin:zai-start-plan\\GLM-9"],
    );
    const glm54 = models.find((model) => model.slug === "builtin:zai-start-plan\\GLM-5.4");
    assert.equal(
      glm54?.capabilities?.optionDescriptors?.find((option) => option.id === "thought")
        ?.currentValue,
      "max",
    );
    assert.isDefined(
      glm54?.capabilities?.optionDescriptors?.find((option) => option.id === "mode"),
    );
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "ZCode live model persistence",
  (it) => {
    it.effect(
      "persists learned Start Plan models and per-model options for the same binary version",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const cacheDir = yield* fs.makeTempDirectoryScoped();
          const input = {
            cacheDir,
            instanceId: ProviderInstanceId.make("zcode-test"),
            settings: testSettings,
          };
          const learnedSlug = "builtin:zai-start-plan\\GLM-9";
          const first = yield* makeZCodeLearnedModelStore(input);
          yield* first.setVersion("1.0.0");
          yield* first.learnCatalog([{ slug: learnedSlug, name: "GLM-9" }]);
          yield* first.learnOptions(
            learnedSlug,
            [
              {
                id: "thought",
                label: "Thinking",
                type: "select",
                options: [{ id: "max", label: "Max" }],
                currentValue: "max",
                role: "reasoning",
              },
            ],
            "live",
          );

          const recreated = yield* makeZCodeLearnedModelStore(input);
          yield* recreated.setVersion("1.0.0");
          const learned = yield* recreated.get;
          assert.deepEqual(learned.catalog, [learnedSlug]);
          assert.equal(
            learned.models
              .get(learnedSlug)
              ?.optionDescriptors.find((option) => option.id === "thought")?.currentValue,
            "max",
          );

          yield* recreated.setVersion("2.0.0");
          assert.deepEqual((yield* recreated.get).catalog, []);
        }),
    );
  },
);
