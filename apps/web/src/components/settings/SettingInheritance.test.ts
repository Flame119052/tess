import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("labels branch naming modes in plain words instead of showing the raw mode", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, branchNamingMode: "semantic" as const };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "branchNamingMode",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Semantic prefix", true],
      ["built-in", "Static prefix", false],
    ]);
  });

  it("labels idle compaction modes and resolves the default layer", () => {
    const cases = [
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
        [
          ["environment", "Inherits", false],
          ["built-in", "When you return", true],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
        [
          ["environment", "Never", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
    ] as const;

    for (const [settings, expected] of cases) {
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });

  it("labels streaming and permission values in plain words", () => {
    const layersFor = (
      patch: Partial<typeof DEFAULT_SERVER_SETTINGS>,
      key: Parameters<typeof settingInheritanceLayers>[2],
    ) => {
      const settings = { ...DEFAULT_SERVER_SETTINGS, ...patch };
      return settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        key,
      );
    };
    const valueOf = (
      layers: ReturnType<typeof settingInheritanceLayers>,
      key: string,
    ): string | undefined => layers.find((layer) => layer.key === key)?.value;

    // Response streaming (Threads page): built-in is "paragraph".
    const streaming = layersFor({ responseStreamingMode: "turn" }, "responseStreamingMode");
    expect(valueOf(streaming, "environment")).toBe("Wait for the full response");
    expect(valueOf(streaming, "built-in")).toBe("Show finished paragraphs");

    // Default permissions (Threads page): built-in is "full-access".
    const permissions = layersFor(
      { defaultRuntimeMode: "approval-required" },
      "defaultRuntimeMode",
    );
    expect(valueOf(permissions, "environment")).toBe("Supervised");
    expect(valueOf(permissions, "built-in")).toBe("Full access");
  });
});
