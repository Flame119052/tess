import { SecretProviderId } from "@t3tools/contracts";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as TessConnectorService from "./TessConnectorService.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";

const serviceEffect = <A, E, R>(
  use: (service: TessConnectorService.TessConnectorService["Service"]) => Effect.Effect<A, E, R>,
  connectors: Parameters<typeof TessConnectorService.layerTest>[0] = [],
) =>
  Effect.gen(function* () {
    const service = yield* TessConnectorService.TessConnectorService;
    return yield* use(service);
  }).pipe(Effect.orDie, Effect.provide(TessConnectorService.layerTest(connectors)), Effect.scoped);

describe("TessConnectorService", () => {
  it.effect("adds the filesystem preset scoped to explicit roots", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        const added = yield* connectors.add({
          presetId: "filesystem",
          filesystemRoots: ["/notes", "/notes", "/inbox exports"],
        });
        expect(added.authorization).toBe("not_required");
        expect(added.command).toBe("npx");
        expect(added.args).toEqual([
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/notes",
          "/inbox exports",
        ]);
        const listed = yield* connectors.list;
        expect(listed.map((connector) => connector.id)).toEqual(["filesystem"]);
        expect(yield* connectors.catalog).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ presetId: "github" }),
            expect.objectContaining({ presetId: "brave-search" }),
          ]),
        );
      }),
    ),
  );

  it.effect("authorizes GitHub without exposing credential material in its summary", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        const added = yield* connectors.add({ presetId: "github" });
        expect(added.authorization).toBe("required");
        const authorized = yield* connectors.authorize("github", { token: "github-secret" });
        expect(authorized.authorization).toBe("authorized");
        expect(authorized.authConfigured).toBe(true);
        expect(JSON.stringify(authorized)).not.toContain("github-secret");
      }),
    ),
  );

  it.effect("exports enabled authorized connectors as provider-neutral MCP servers", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        yield* connectors.add({
          presetId: "github",
          secrets: { token: "github-secret" },
        });
        yield* connectors.add({
          presetId: "brave-search",
          secrets: { BRAVE_API_KEY: "brave-secret" },
        });
        yield* connectors.setEnabled("brave-search", false);
        expect(yield* connectors.exportMcpServers).toEqual([
          {
            name: "github",
            transport: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: { Authorization: "Bearer github-secret" },
            enabledTools: [],
          },
        ]);
      }),
    ),
  );

  it.effect("rescopes a filesystem connector and rebuilds its official server arguments", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        yield* connectors.add({ presetId: "filesystem", filesystemRoots: ["/notes"] });
        const scoped = yield* connectors.updateScope({
          id: "filesystem",
          capabilities: ["read"],
          toolAllowlist: ["read_file", "list_directory"],
          filesystemRoots: ["/notes/review"],
        });
        expect(scoped.capabilities).toEqual(["read"]);
        expect(scoped.toolAllowlist).toEqual(["read_file", "list_directory"]);
        expect(scoped.args).toEqual([
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/notes/review",
        ]);
      }),
    ),
  );

  it.effect("removes a connector as the reverse action and publishes lifecycle events", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        const eventQueue = yield* connectors.events.pipe(
          Stream.take(2),
          Stream.toQueue({ capacity: "unbounded" }),
        );
        yield* Effect.yieldNow;
        yield* connectors.add({ presetId: "filesystem", filesystemRoots: ["/notes"] });
        const removed = yield* connectors.remove("filesystem");
        expect(removed.id).toBe("filesystem");
        expect(yield* connectors.list).toEqual([]);
        const events = [yield* Queue.take(eventQueue), yield* Queue.take(eventQueue)];
        expect(events.map((event) => event.type)).toEqual(["connector_added", "connector_removed"]);
      }),
    ),
  );

  it.effect("adds and authorizes a custom connector with its declared secret keys", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        const added = yield* connectors.add({
          id: "notes",
          label: "Notes",
          transport: "http",
          url: "https://notes.example.test/mcp",
          capabilities: ["read", "write"],
          requiredSecrets: ["token"],
        });
        expect(added.authorization).toBe("required");
        const authorized = yield* connectors.authorize("notes", { token: "notes-secret" });
        expect(authorized.authorization).toBe("authorized");
        expect(authorized.authConfigured).toBe(true);
        expect(JSON.stringify(authorized)).not.toContain("notes-secret");
        expect(yield* connectors.exportMcpServers).toEqual([
          {
            name: "notes",
            transport: "http",
            url: "https://notes.example.test/mcp",
            headers: { Authorization: "Bearer notes-secret" },
            enabledTools: [],
          },
        ]);
      }),
    ),
  );

  it.effect("refuses to empty a filesystem connector's roots while rescoping", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        yield* connectors.add({ presetId: "filesystem", filesystemRoots: ["/notes"] });
        const failure = yield* connectors
          .updateScope({
            id: "filesystem",
            capabilities: ["read"],
            toolAllowlist: [],
            filesystemRoots: [],
          })
          .pipe(Effect.flip);
        expect(failure.code).toBe("invalid_request");
        const [connector] = yield* connectors.list;
        expect(connector?.args).toEqual([
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/notes",
        ]);
      }),
    ),
  );

  it.effect("rejects duplicates, unknown connectors, and unneeded authorization clearly", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        yield* connectors.add({ presetId: "filesystem", filesystemRoots: ["/notes"] });
        const duplicate = yield* connectors
          .add({ presetId: "filesystem", filesystemRoots: ["/other"] })
          .pipe(Effect.flip);
        expect(duplicate.code).toBe("connector_exists");
        const missing = yield* connectors.remove("missing").pipe(Effect.flip);
        expect(missing.code).toBe("connector_unknown");
        const unneeded = yield* connectors
          .authorize("filesystem", { token: "unused" })
          .pipe(Effect.flip);
        expect(unneeded.code).toBe("authorization_not_required");
      }),
    ),
  );

  it.effect("rejects malformed transports and undeclared credential keys", () =>
    serviceEffect((connectors) =>
      Effect.gen(function* () {
        const presetTransport = yield* connectors
          .add({
            presetId: "github",
            transport: "http",
            url: "https://example.invalid/mcp",
          })
          .pipe(Effect.flip);
        expect(presetTransport.code).toBe("invalid_request");

        const missingCommand = yield* connectors
          .add({ id: "broken-stdio", transport: "stdio" })
          .pipe(Effect.flip);
        expect(missingCommand.code).toBe("invalid_transport");

        const mixedTransport = yield* connectors
          .add({
            id: "broken-http",
            transport: "http",
            url: "https://example.invalid/mcp",
            env: { TOKEN: "secret" },
          })
          .pipe(Effect.flip);
        expect(mixedTransport.code).toBe("invalid_transport");

        yield* connectors.add({ presetId: "github" });
        const unknownSecret = yield* connectors
          .authorize("github", { typo: "secret" })
          .pipe(Effect.flip);
        expect(unknownSecret.code).toBe("invalid_request");
        const [github] = yield* connectors.list;
        expect(github?.authorization).toBe("required");
      }),
    ),
  );

  it.effect("resolves secret-backed connector credentials at the MCP transport boundary", () => {
    const reference = {
      provider: SecretProviderId.make("homelab"),
      reference: "github#token",
    };
    const reads: Array<string> = [];
    const resolver = SecretResolver.of({
      read: (references) =>
        Effect.sync(() => {
          reads.push(...references.map((entry) => entry.reference));
          return references.map(() => "resolved-github-secret");
        }),
      invalidate: () => Effect.void,
      label: (provider) => Effect.succeed(provider),
    });
    const layer = TessConnectorService.layerTest().pipe(
      Layer.provideMerge(Layer.succeed(SecretResolver, resolver)),
    );

    return Effect.gen(function* () {
      const connectors = yield* TessConnectorService.TessConnectorService;
      yield* connectors.add({ presetId: "github", secrets: { token: reference } });
      expect(yield* connectors.exportMcpServers).toEqual([
        {
          name: "github",
          transport: "http",
          url: "https://api.githubcopilot.com/mcp/",
          headers: { Authorization: "Bearer resolved-github-secret" },
          enabledTools: [],
        },
      ]);
      expect(reads).toEqual(["github#token"]);
      const [listed] = yield* connectors.list;
      expect(JSON.stringify(listed)).not.toContain("resolved-github-secret");
    }).pipe(Effect.provide(layer), Effect.scoped);
  });

  it.effect("passes exported connectors into the warm subscription session request", () => {
    const requests: Array<TessSubscriptionAdapter.TessSubscriptionSessionRequest> = [];
    const driver: TessSubscriptionAdapter.TessSubscriptionDriver = {
      describe: () =>
        Effect.succeed({
          instanceId: "claude",
          driverKind: "claudeAgent",
          enabled: true,
          modelIds: ["claude-haiku-5-5"],
          tess: { openSession: () => Effect.die("unused") },
        }),
      openSession: (request) =>
        Effect.sync(() => {
          requests.push(request);
          return {
            stream: () => Stream.empty,
            close: Effect.void,
          };
        }),
    };
    const layer = TessSubscriptionAdapter.layerWithDriver(driver).pipe(
      Layer.provideMerge(TessConnectorService.layerTest()),
    );
    return Effect.gen(function* () {
      const connectors = yield* TessConnectorService.TessConnectorService;
      yield* connectors.add({ presetId: "github", secrets: { token: "github-secret" } });
      const adapter = yield* TessSubscriptionAdapter.TessSubscriptionAdapter;
      yield* adapter.prewarm({
        sessionId: "default",
        providerInstanceId: "claude",
        model: "claude-haiku-5-5",
        systemPrompt: "Tess",
        tools: [],
      });
      const [request] = requests;
      expect(request?.mcpServers).toEqual([
        expect.objectContaining({
          name: "github",
          transport: "http",
          headers: { Authorization: "Bearer github-secret" },
        }),
      ]);
      expect(String(request?.systemPrompt)).not.toContain("github-secret");
    }).pipe(Effect.provide(layer), Effect.scoped);
  });
});
