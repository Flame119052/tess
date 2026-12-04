import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";
import {
  TESS_MIND_SWE_MODEL,
  TESS_MIND_SWE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
} from "./tessMind.ts";
import {
  DEFAULT_TESS_RUNTIME_CONFIG,
  TESS_RUNTIME_ROLE_MODEL_OVERRIDE_ROLES,
  TessRuntimeConfig,
  TessRuntimeConfigPatch,
  TessRuntimeSetRoleModelRequest,
  resolveTessRuntimeRoleModel,
} from "./tessRuntime.ts";

const decodeConfig = Schema.decodeUnknownSync(TessRuntimeConfig);
const encodeConfig = Schema.encodeSync(TessRuntimeConfig);
const decodePatch = Schema.decodeUnknownSync(TessRuntimeConfigPatch);
const decodeSetRoleModel = Schema.decodeUnknownSync(TessRuntimeSetRoleModelRequest);

const configuredBrain = {
  ...DEFAULT_TESS_RUNTIME_CONFIG,
  providerMode: "subscription-cli" as const,
  subscriptionProviderInstanceId: "claude-main",
  subscriptionModel: "claude-haiku-5-5",
};

describe("Tess runtime role models", () => {
  it("defaults mind roles to Terra and the judge to SWE while the brain stays automatic", () => {
    const config = decodeConfig({});
    const terra = {
      instanceId: ProviderInstanceId.make(TESS_MIND_TERRA_PROVIDER_INSTANCE_ID),
      model: TESS_MIND_TERRA_MODEL,
    };

    expect(config.roleModels).toEqual({
      dreaming: terra,
      selfImprovementScout: terra,
      selfImprovementResearcher: terra,
      selfImprovementReviewer: terra,
      evalJudge: {
        instanceId: ProviderInstanceId.make(TESS_MIND_SWE_PROVIDER_INSTANCE_ID),
        model: TESS_MIND_SWE_MODEL,
      },
    });
    expect(resolveTessRuntimeRoleModel(config, "brain")).toEqual({
      providerMode: "subscription-cli",
      providerInstanceId: "",
      model: "",
      inherited: false,
    });
    expect(resolveTessRuntimeRoleModel(config, "dreaming")).toEqual({
      providerMode: "subscription-cli",
      providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_TERRA_MODEL,
      inherited: false,
    });
  });

  it("resolves every cleared role back to the brain", () => {
    const config = {
      ...configuredBrain,
      roleModels: {
        dreaming: null,
        selfImprovementScout: null,
        selfImprovementResearcher: null,
        selfImprovementReviewer: null,
        evalJudge: null,
      },
    };

    for (const role of TESS_RUNTIME_ROLE_MODEL_OVERRIDE_ROLES) {
      expect(resolveTessRuntimeRoleModel(config, role)).toEqual({
        providerMode: "subscription-cli",
        providerInstanceId: "claude-main",
        model: "claude-haiku-5-5",
        inherited: true,
      });
    }
  });

  it("uses a stored provider/model override only for its own role", () => {
    const config = {
      ...configuredBrain,
      roleModels: {
        ...configuredBrain.roleModels,
        dreaming: null,
        selfImprovementScout: {
          instanceId: ProviderInstanceId.make("opencode-main"),
          model: "opencode/deepseek-v4.1-flash-free",
        },
      },
    };

    expect(resolveTessRuntimeRoleModel(config, "selfImprovementScout")).toEqual({
      providerMode: "subscription-cli",
      providerInstanceId: "opencode-main",
      model: "opencode/deepseek-v4.1-flash-free",
      inherited: false,
    });
    expect(resolveTessRuntimeRoleModel(config, "dreaming")).toEqual({
      providerMode: "subscription-cli",
      providerInstanceId: "claude-main",
      model: "claude-haiku-5-5",
      inherited: true,
    });
  });

  it("round-trips role overrides through the persisted runtime config", () => {
    const config = {
      ...configuredBrain,
      roleModels: {
        ...configuredBrain.roleModels,
        evalJudge: {
          instanceId: ProviderInstanceId.make("codex-main"),
          model: "gpt-5.3-codex-spark",
        },
      },
    };

    expect(decodeConfig(JSON.parse(JSON.stringify(encodeConfig(config))))).toEqual(config);
  });

  it("keeps an omitted role unchanged in a patch and treats null as an explicit clear", () => {
    expect(
      decodePatch({
        roleModels: {
          dreaming: null,
          selfImprovementResearcher: {
            instanceId: ProviderInstanceId.make("opencode-main"),
            model: "opencode/deepseek-v4.1-flash-free",
          },
        },
      }),
    ).toEqual({
      roleModels: {
        dreaming: null,
        selfImprovementResearcher: {
          instanceId: ProviderInstanceId.make("opencode-main"),
          model: "opencode/deepseek-v4.1-flash-free",
        },
      },
    });
  });

  it("rejects an unknown role and an empty provider or model at the wire boundary", () => {
    expect(() =>
      decodeSetRoleModel({
        role: "planner",
        selection: { instanceId: "opencode-main", model: "free-model" },
      }),
    ).toThrow();
    expect(() =>
      decodeSetRoleModel({
        role: "dreaming",
        selection: { instanceId: " ", model: "free-model" },
      }),
    ).toThrow();
    expect(() =>
      decodeSetRoleModel({
        role: "dreaming",
        selection: { instanceId: "opencode-main", model: " " },
      }),
    ).toThrow();
  });
});
