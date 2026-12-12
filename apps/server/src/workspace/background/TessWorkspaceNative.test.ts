// oxlint-disable effecttsgo/node-builtin-import -- The test exercises a real temporary native helper process.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as TessWorkspaceNative from "./TessWorkspaceNative.ts";

const fakeHelper = `
console.log(JSON.stringify({ type: "ready" }));
let buffer = "";
const respond = (record, result) => {
  process.stdout.write(JSON.stringify({ id: record.id, ok: true, result }) + "\\n");
};
const status = () => ({
  permissions: { screenRecording: "granted", accessibility: "granted" },
  display: {
    displayId: 5,
    width: 1280,
    height: 800,
    frame: { x: -1280, y: 0, width: 1280, height: 800 },
  },
  ownedPids: [4242],
  windows: [{ windowId: 42, pid: 4242, appName: "Fake", title: "Fake window" }],
});
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const record = JSON.parse(line);
    if (record.type === "start" || record.type === "status") respond(record, status());
    else if (record.type === "act") respond(record, {});
    else if (record.type === "stop") respond(record, { stopped: true });
    else {
      process.stdout.write(JSON.stringify({
        id: record.id,
        ok: false,
        error: { message: "unsupported " + record.type },
      }) + "\\n");
    }
  }
});
process.stdin.on("end", () => {
  require("node:fs").writeFileSync(process.env.TESS_WORKSPACE_FAKE_EOF_MARKER, "eof");
  process.exit(0);
});
`;

it.effect("native bridge exchanges JSON lines and closes stdin so EOF teardown runs", () =>
  Effect.gen(function* () {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-workspace-native-"));
    const helperPath = NodePath.join(directory, "fake-tess-workspace");
    const eofMarkerPath = NodePath.join(directory, "eof");
    NodeFS.writeFileSync(helperPath, `#!/usr/bin/env node\n${fakeHelper}`, { mode: 0o755 });
    vi.stubEnv("TESS_WORKSPACE_HELPER_PATH", helperPath);
    vi.stubEnv("TESS_WORKSPACE_FAKE_EOF_MARKER", eofMarkerPath);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

    const native = yield* TessWorkspaceNative.TessWorkspaceNative.pipe(
      Effect.provide(TessWorkspaceNative.layer),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
    expect(native.available).toBe(true);
    const session = yield* native.start({
      sessionId: "workspace-native-test",
      width: 1280,
      height: 800,
    });
    const status = yield* session.status();
    expect(status.display).toMatchObject({ width: 1280, height: 800 });
    expect(status.ownedPids).toEqual([4242]);
    yield* session.act({ kind: "type", pid: 4242, text: "hello" });
    yield* session.stop();
    expect(NodeFS.readFileSync(eofMarkerPath, "utf8")).toBe("eof");
  }),
);
