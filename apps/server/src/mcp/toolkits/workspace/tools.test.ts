import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { WorkspaceToolkit } from "./tools.ts";

it("exports provider-compatible object schemas for every workspace tool", () => {
  for (const tool of Object.values(WorkspaceToolkit.tools)) {
    const schema = Tool.getJsonSchema(tool) as {
      readonly type?: unknown;
      readonly properties?: Readonly<Record<string, unknown>>;
      readonly anyOf?: unknown;
      readonly oneOf?: unknown;
    };
    expect(schema.type, `${tool.name} must export a top-level object schema`).toBe("object");
    expect(schema.anyOf, `${tool.name} must not export a root anyOf`).toBeUndefined();
    expect(schema.oneOf, `${tool.name} must not export a root oneOf`).toBeUndefined();
    if (tool.name !== "workspace_start") {
      expect(
        schema.properties?.sessionId,
        `${tool.name} must target a workspace session`,
      ).toBeDefined();
    }
  }
});

it("workspace_start accepts dimensions, an app allowlist, and a browser target", () => {
  const decode = Schema.decodeUnknownSync(WorkspaceToolkit.tools.workspace_start.parametersSchema);
  expect(decode({})).toEqual({});
  expect(
    decode({
      label: "Research workspace",
      width: 1280,
      height: 800,
      browser: { url: "https://example.com" },
      allowedApps: ["com.apple.TextEdit"],
    }),
  ).toEqual({
    label: "Research workspace",
    width: 1280,
    height: 800,
    browser: { url: "https://example.com" },
    allowedApps: ["com.apple.TextEdit"],
  });
  expect(() => decode({ width: 100 })).toThrow();
  expect(() => decode({ browser: { url: "javascript:alert(1)" } })).toThrow();
});

it("workspace_snapshot accepts display, window, and browser targets", () => {
  const decode = Schema.decodeUnknownSync(
    WorkspaceToolkit.tools.workspace_snapshot.parametersSchema,
  );
  expect(decode({ sessionId: "workspace-1" })).toEqual({ sessionId: "workspace-1" });
  expect(
    decode({ sessionId: "workspace-1", target: { _tag: "display" }, includeImage: true }),
  ).toEqual({
    sessionId: "workspace-1",
    target: { _tag: "display" },
    includeImage: true,
  });
  expect(decode({ sessionId: "workspace-1", target: { _tag: "window", windowId: 42 } })).toEqual({
    sessionId: "workspace-1",
    target: { _tag: "window", windowId: 42 },
  });
  expect(decode({ sessionId: "workspace-1", target: { _tag: "browser", tabId: "tab-1" } })).toEqual(
    {
      sessionId: "workspace-1",
      target: { _tag: "browser", tabId: "tab-1" },
    },
  );
  expect(() =>
    decode({ sessionId: "workspace-1", target: { _tag: "window", windowId: 0 } }),
  ).toThrow();
});

it("workspace_act requires bounded native ownership fields and allows pause controls", () => {
  const decode = Schema.decodeUnknownSync(WorkspaceToolkit.tools.workspace_act.parametersSchema);
  expect(decode({ sessionId: "workspace-1", action: { _tag: "pause" } })).toEqual({
    sessionId: "workspace-1",
    action: { _tag: "pause" },
  });
  expect(
    decode({ sessionId: "workspace-1", action: { _tag: "type", pid: 42, text: "hello" } }),
  ).toEqual({
    sessionId: "workspace-1",
    action: { _tag: "type", pid: 42, text: "hello" },
  });
  expect(() =>
    decode({ sessionId: "workspace-1", action: { _tag: "type", text: "hello" } }),
  ).toThrow();
  expect(() =>
    decode({ sessionId: "workspace-1", action: { _tag: "key", pid: 42, key: "x".repeat(65) } }),
  ).toThrow();
});
