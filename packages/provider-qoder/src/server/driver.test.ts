import { assert, describe, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  qoderPermissionDisposition,
  qoderRequiresSignIn,
  qoderRuntimeModeForSessionMode,
  qoderSessionModeForPolicy,
  QODER_SUPPORTED_RUNTIME_MODES,
} from "./acpSupport.ts";
import { resolveQoderExecutable } from "./executable.ts";
import {
  buildInitialQoderProviderSnapshot,
  qoderAuthFromStatus,
  qoderLoginKeyFromStatus,
} from "./status.ts";

const cwd = "/work/project";
const editRequest: EffectAcpSchema.RequestPermissionRequest = {
  options: [],
  sessionId: "qoder-session",
  toolCall: { kind: "edit", locations: [{ path: "src/index.ts" }], toolCallId: "edit-1" },
};

describe("QoderDriver", () => {
  it.effect("waits for discovery before offering a model", () =>
    Effect.gen(function* () {
      const provider = yield* buildInitialQoderProviderSnapshot({
        enabled: true,
        binaryPath: "",
        customModels: [],
      });
      assert.deepEqual(provider.models, []);
    }),
  );
  it("reads only the sign-in state and plan from qodercli status -o json", () => {
    const signedIn = JSON.stringify({
      logged_in: true,
      version: "1.1.114",
      allow_byok: false,
      auth_source: "oauth",
      plan: "Pro",
      email: "private@example.com",
      username: "private-name",
    });
    assert.deepEqual(qoderAuthFromStatus({ code: 0, stdout: signedIn }, {}), {
      status: "authenticated",
      label: "Qoder Pro",
    });
    const userTypeOnly = JSON.stringify({
      logged_in: true,
      version: "1.2.0",
      user_type: "personal_professional",
      email: "private@example.com",
      username: "private-name",
    });
    assert.deepEqual(qoderAuthFromStatus({ code: 0, stdout: userTypeOnly }, {}), {
      status: "authenticated",
      label: "Qoder Pro",
    });
    assert.deepEqual(
      qoderAuthFromStatus({ code: 0, stdout: signedIn }, { QODER_PERSONAL_ACCESS_TOKEN: "x" }),
      { status: "unauthenticated" },
    );
    assert.deepEqual(
      qoderAuthFromStatus(
        { code: 0, stdout: signedIn },
        { QODER_PERSONAL_ACCESS_TOKEN: "x" },
        true,
      ),
      { status: "authenticated", type: "api_key", label: "Qoder access token" },
    );
    assert.deepEqual(
      qoderAuthFromStatus({ code: 0, stdout: '{"logged_in":false,"version":"1.1.114"}\n' }, {}),
      { status: "unauthenticated" },
    );
    const tokenOnly = { QODER_PERSONAL_ACCESS_TOKEN: "test" };
    const noLogin = { code: 0, stdout: '{"logged_in":false}' };
    assert.deepEqual(qoderAuthFromStatus(noLogin, tokenOnly, "unavailable"), { status: "unknown" });
    assert.deepEqual(qoderAuthFromStatus(noLogin, tokenOnly, true), {
      status: "authenticated",
      type: "api_key",
      label: "Qoder access token",
    });
    assert.deepEqual(qoderAuthFromStatus(noLogin, tokenOnly, false), { status: "unauthenticated" });
    assert.deepEqual(qoderAuthFromStatus({ code: 0, stdout: "not json" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(qoderAuthFromStatus({ code: 1, stdout: signedIn }, {}), {
      status: "unknown",
    });
  });

  it("derives a stable login key across volatile status fields and changes on account switch", () => {
    const first = JSON.stringify({
      logged_in: true,
      version: "1.1.114",
      avatar_url: "https://example.invalid/a?sig=1",
      email: "user-a@example.com",
      username: "user-a",
      user_type: "personal_professional",
      auth_source: "oauth",
    });
    const bumpedVersion = JSON.stringify({
      logged_in: true,
      version: "1.2.0",
      avatar_url: "https://example.invalid/a?sig=2",
      email: "user-a@example.com",
      username: "user-a",
      user_type: "personal_professional",
      auth_source: "oauth",
    });
    const switchedAccount = JSON.stringify({
      logged_in: true,
      version: "1.2.0",
      email: "user-b@example.com",
      username: "user-b",
      user_type: "personal_professional",
      auth_source: "oauth",
    });
    assert.strictEqual(qoderLoginKeyFromStatus(first), qoderLoginKeyFromStatus(bumpedVersion));
    assert.notStrictEqual(qoderLoginKeyFromStatus(first), qoderLoginKeyFromStatus(switchedAccount));
  });

  it("maps every T3 runtime mode onto a native Qoder mode and back", () => {
    for (const runtimeMode of QODER_SUPPORTED_RUNTIME_MODES) {
      const mode = qoderSessionModeForPolicy({ runtimeMode, interactionMode: "default", cwd });
      assert.equal(qoderRuntimeModeForSessionMode(mode), runtimeMode);
    }
    assert.equal(
      qoderSessionModeForPolicy({ runtimeMode: "full-access", interactionMode: "default", cwd }),
      "yolo",
    );
    assert.equal(
      qoderSessionModeForPolicy({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
        approvalPolicy: "on-request",
      }),
      "default",
    );
    assert.isUndefined(qoderRuntimeModeForSessionMode("dontAsk"));
  });

  it("sends what Qoder's auto classifier still asks about to the user", () => {
    assert.equal(
      qoderPermissionDisposition(
        { runtimeMode: "auto", interactionMode: "default", cwd },
        editRequest,
      ),
      "ask",
    );
    assert.equal(
      qoderPermissionDisposition(
        { runtimeMode: "full-access", interactionMode: "default", cwd },
        editRequest,
      ),
      "allow",
    );
  });

  it("treats only ACP auth_required as a sign-in prompt", () => {
    const authRequired = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "Authentication required",
    });
    const otherError = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "Rate limited",
    });
    assert.isTrue(qoderRequiresSignIn(authRequired));
    assert.isFalse(qoderRequiresSignIn(otherError));
    assert.isFalse(qoderRequiresSignIn(new Error("Authentication required")));
  });

  it.effect("launches the newest managed qodercli, then the installer's, then PATH", () => {
    const base = FileSystem.makeNoop({});
    const fileInfo = (type: FileSystem.File.Type) =>
      Effect.succeed<FileSystem.File.Info>({
        type,
        mtime: Option.none(),
        atime: Option.none(),
        birthtime: Option.none(),
        dev: 0n,
        ino: Option.none(),
        mode: 0o755,
        nlink: Option.none(),
        uid: Option.none(),
        gid: Option.none(),
        rdev: Option.none(),
        size: ByteSize.bytes(0),
        blksize: Option.none(),
        blocks: Option.none(),
      });
    const resolveWith = (files: ReadonlySet<string>, versions: Array<string>) =>
      resolveQoderExecutable({
        settings: { binaryPath: "" },
        baseDir: "/tess",
        home: "/home/me",
      }).pipe(
        Effect.provide(
          Layer.merge(
            FileSystem.layerNoop({
              readDirectory: (path) =>
                path === "/tess/tools/qoder" ? Effect.succeed(versions) : base.readDirectory(path),
              stat: (path) => (files.has(path) ? fileInfo("File") : base.stat(path)),
            }),
            Path.layer,
          ),
        ),
      );

    return Effect.gen(function* () {
      assert.equal(
        yield* resolveWith(
          new Set([
            "/tess/tools/qoder/1.1.9/npm/bin/qodercli",
            "/tess/tools/qoder/1.1.114/npm/bin/qodercli",
          ]),
          ["1.1.9", "1.1.114", "latest", ".DS_Store"],
        ),
        "/tess/tools/qoder/1.1.114/npm/bin/qodercli",
      );
      assert.equal(
        yield* resolveWith(new Set(["/home/me/.qoder/bin/qodercli/qodercli"]), ["1.1.114"]),
        "/home/me/.qoder/bin/qodercli/qodercli",
      );
      assert.equal(yield* resolveWith(new Set(), []), "qodercli");
      assert.equal(
        yield* resolveQoderExecutable({
          settings: { binaryPath: "/opt/qodercli" },
          baseDir: "/tess",
          home: "/home/me",
        }).pipe(Effect.provide(Layer.merge(FileSystem.layerNoop({}), Path.layer))),
        "/opt/qodercli",
      );
    });
  });
});
