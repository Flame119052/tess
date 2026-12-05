import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as NodeSqlite from "node:sqlite";

import { readOpenCodeGoUsageLimits } from "./usageLimits.ts";

// Both bodies are the real OpenCode answers measured on omarchy: the active
// stored key belongs to an account whose Go subscription ended, and the older
// auth.json key has expired.
const NO_GO_SUBSCRIPTION = {
  status: 403,
  body: JSON.stringify({
    type: "error",
    error: { type: "EntitlementError", message: "OpenCode Go subscription required." },
    metadata: { workspace: "wrk_demo", reason: "ended" },
  }),
};
const EXPIRED_KEY = {
  status: 401,
  body: JSON.stringify({
    error: { type: "authentication_error", code: "api_key_expired", message: "Expired." },
  }),
};

const responder =
  (answers: Readonly<Record<string, { readonly status: number; readonly body: string }>>) =>
  (request: HttpClientRequest.HttpClientRequest) =>
    Effect.sync(() => {
      expect(request.url).toBe("https://opencode.ai/zen/go/v1/usage");
      const key = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const answer = answers[key];
      return HttpClientResponse.fromWeb(
        request,
        answer === undefined
          ? Response.json({ error: { message: "unexpected key" } }, { status: 400 })
          : new Response(answer.body, { status: answer.status }),
      );
    });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("OpenCode Go usage limits", (it) => {
  it.effect(
    "reports nothing to read, not a failure, when the stored keys have no Go subscription left",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-go-" });
        const openCodeDir = path.join(dataHome, "opencode");
        yield* fs.makeDirectory(openCodeDir, { recursive: true });
        // OpenCode 2 keeps the active key in its database; auth.json holds a replaced one.
        yield* fs.writeFileString(
          path.join(openCodeDir, "auth.json"),
          JSON.stringify({ "opencode-go": { type: "api", key: "expired-key" } }),
        );
        const database = new NodeSqlite.DatabaseSync(path.join(openCodeDir, "opencode.db"));
        database.exec(
          "CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)",
        );
        database
          .prepare(
            "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            "1",
            "opencode-go",
            "OpenCode Go",
            JSON.stringify({ type: "key", key: "active-key" }),
            1,
            1,
            1,
          );
        database.close();

        const limits = yield* readOpenCodeGoUsageLimits({
          enabled: true,
          serverUrl: "",
          environment: { XDG_DATA_HOME: dataHome },
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(
              responder({ "active-key": NO_GO_SUBSCRIPTION, "expired-key": EXPIRED_KEY }),
            ),
          ),
        );

        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toEqual({ reason: "unsupported" });
      }),
  );
});
