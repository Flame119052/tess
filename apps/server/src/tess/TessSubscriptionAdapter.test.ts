import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { TessModelStreamChunk } from "./TessModelClient.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import type { TessToolDescriptor } from "./TessToolRegistry.ts";

const text = (value: string): TessModelStreamChunk => ({ type: "text_delta", text: value });
const finish: TessModelStreamChunk = { type: "finish", finishReason: "stop" };

interface FakeDriverParts {
  readonly driver: TessSubscriptionAdapter.TessSubscriptionDriver;
  readonly opened: Ref.Ref<ReadonlyArray<TessSubscriptionAdapter.TessSubscriptionSessionRequest>>;
  readonly turns: Ref.Ref<ReadonlyArray<string>>;
  readonly closed: Ref.Ref<number>;
  readonly described: Ref.Ref<ReadonlyArray<string>>;
}

const instance: TessSubscriptionAdapter.TessSubscriptionInstanceSummary = {
  instanceId: "claude-main",
  driverKind: "claude",
  enabled: true,
  modelIds: ["claude-sonnet-4"],
};

const constitution =
  "You are Tess, Krishay's fast, voice-first personal assistant in the Tess app.";

const makeFakeDriver = (options?: {
  readonly chunks?: ReadonlyArray<TessModelStreamChunk>;
  readonly available?: boolean;
}): Effect.Effect<FakeDriverParts> =>
  Effect.gen(function* () {
    const opened = yield* Ref.make<
      ReadonlyArray<TessSubscriptionAdapter.TessSubscriptionSessionRequest>
    >([]);
    const turns = yield* Ref.make<ReadonlyArray<string>>([]);
    const closed = yield* Ref.make(0);
    const described = yield* Ref.make<ReadonlyArray<string>>([]);
    const chunks = options?.chunks ?? [text("It's "), text("quarter past three."), finish];
    const driver: TessSubscriptionAdapter.TessSubscriptionDriver = {
      describe: (request) =>
        Effect.gen(function* () {
          yield* Ref.update(described, (seen) => [...seen, request.providerInstanceId]);
          if (options?.available === false) {
            return yield* new TessSubscriptionAdapter.TessSubscriptionError({
              code: "instance_unknown",
              detail: "no such instance",
            });
          }
          return { ...instance, instanceId: request.providerInstanceId };
        }),
      openSession: (request) =>
        Effect.gen(function* () {
          yield* Ref.update(opened, (seen) => [...seen, request]);
          return {
            stream: ({ text: spoken }) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  yield* Ref.update(turns, (seen) => [...seen, spoken]);
                  return Stream.fromIterable(chunks);
                }),
              ),
            close: Ref.update(closed, (count) => count + 1),
          };
        }),
    };
    return { driver, opened, turns, closed, described };
  });

const sessionRequest = (
  sessionId = "default",
): TessSubscriptionAdapter.TessSubscriptionSessionRequest => ({
  sessionId,
  providerInstanceId: "claude-main",
  model: "claude-sonnet-4",
  systemPrompt: constitution,
  tools: [{ name: "get_current_time", description: "Reads the clock." }],
});

describe("Tess subscription prompt", () => {
  it("keeps coding-agent tooling out of the manifest Tess's CLI session is given", () => {
    const descriptors: ReadonlyArray<TessToolDescriptor> = [
      {
        name: "get_current_time",
        description: "Reads the clock.",
        parameters: {},
        riskLevel: "read",
      },
      {
        name: "apply_patch",
        description: "Edits a file.",
        parameters: {},
        riskLevel: "reversible",
      },
      { name: "bash", description: "Runs a shell command.", parameters: {}, riskLevel: "read" },
      {
        name: "write_file",
        description: "Writes a file.",
        parameters: {},
        riskLevel: "reversible",
      },
    ];

    expect(TessSubscriptionAdapter.selectTessSubscriptionTools(descriptors)).toEqual([
      { name: "get_current_time", description: "Reads the clock." },
    ]);
  });

  it("builds the constitution plus the manifest and nothing else", () => {
    const prompt = TessSubscriptionAdapter.buildTessSubscriptionPrompt({
      systemPrompt: constitution,
      tools: [{ name: "get_current_time", description: "Reads the clock." }],
    });

    expect(prompt.startsWith(constitution)).toBe(true);
    expect(prompt).toContain("Tools you may call:");
    expect(prompt).toContain("- get_current_time: Reads the clock.");
    expect(prompt).toContain("<tess_tool_call>");
    // No repository, file-editing, or shell boilerplate rides along with a voice session.
    for (const boilerplate of ["apply_patch", "cwd", "working directory", "diff", "git commit"]) {
      expect(prompt).not.toContain(boilerplate);
    }
  });

  it("hashes the same prompt to the same key and a different manifest to a different one", () => {
    const base = { systemPrompt: constitution, tools: [{ name: "a", description: "b" }] };
    expect(TessSubscriptionAdapter.tessSubscriptionPromptHash(base)).toBe(
      TessSubscriptionAdapter.tessSubscriptionPromptHash({ ...base }),
    );
    expect(
      TessSubscriptionAdapter.tessSubscriptionPromptHash({
        systemPrompt: constitution,
        tools: [{ name: "a", description: "c" }],
      }),
    ).not.toBe(TessSubscriptionAdapter.tessSubscriptionPromptHash(base));
  });
});

describe("TessSubscriptionAdapter", () => {
  it.effect("reuses one warm CLI session across turns and sends only the spoken words", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDriver();
      const adapter = yield* TessSubscriptionAdapter.TessSubscriptionAdapter.pipe(
        Effect.provide(TessSubscriptionAdapter.layerWithDriver(fake.driver)),
      );

      const first = yield* adapter
        .streamTurn({ ...sessionRequest(), text: "What time is it?" })
        .pipe(Stream.runCollect);
      const second = yield* adapter
        .streamTurn({ ...sessionRequest(), text: "And in an hour?" })
        .pipe(Stream.runCollect);

      expect([...first]).toEqual([
        text("It's "),
        text("quarter past three."),
        { type: "finish", finishReason: "stop" },
      ]);
      expect([...second]).toHaveLength(3);

      // One CLI process for both turns: the second never pays for a cold start.
      expect(yield* Ref.get(fake.opened)).toHaveLength(1);
      expect(yield* Ref.get(fake.turns)).toEqual(["What time is it?", "And in an hour?"]);
      const warm = yield* adapter.warmSessions;
      expect(warm).toEqual([
        expect.objectContaining({ sessionId: "default", turns: 2, model: "claude-sonnet-4" }),
      ]);
    }),
  );

  it.effect("hands the CLI the stripped Tess prompt, never a coding-agent one", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDriver();
      const adapter = yield* TessSubscriptionAdapter.TessSubscriptionAdapter.pipe(
        Effect.provide(TessSubscriptionAdapter.layerWithDriver(fake.driver)),
      );

      yield* adapter.streamTurn({ ...sessionRequest(), text: "Hello." }).pipe(Stream.runDrain);

      const [opened] = yield* Ref.get(fake.opened);
      expect(opened?.systemPrompt.startsWith(constitution)).toBe(true);
      expect(opened?.systemPrompt).toContain("- get_current_time: Reads the clock.");
      expect(opened?.tools).toEqual([
        { name: "get_current_time", description: "Reads the clock." },
      ]);
    }),
  );

  it.effect("reopens the session when its model changes, and forgets it when it is closed", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDriver();
      const adapter = yield* TessSubscriptionAdapter.TessSubscriptionAdapter.pipe(
        Effect.provide(TessSubscriptionAdapter.layerWithDriver(fake.driver)),
      );

      yield* adapter.streamTurn({ ...sessionRequest(), text: "One." }).pipe(Stream.runDrain);
      yield* adapter
        .streamTurn({ ...sessionRequest(), model: "claude-opus-4", text: "Two." })
        .pipe(Stream.runDrain);
      expect(yield* Ref.get(fake.opened)).toHaveLength(2);
      expect(yield* Ref.get(fake.closed)).toBe(1);

      expect(yield* adapter.closeSession("default")).toBe(true);
      expect(yield* adapter.closeSession("default")).toBe(false);
      yield* adapter.streamTurn({ ...sessionRequest(), text: "Three." }).pipe(Stream.runDrain);
      expect(yield* Ref.get(fake.opened)).toHaveLength(3);
    }),
  );

  it.effect("warms a session without running a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDriver();
      const adapter = yield* TessSubscriptionAdapter.TessSubscriptionAdapter.pipe(
        Effect.provide(TessSubscriptionAdapter.layerWithDriver(fake.driver)),
      );

      const warmed = yield* adapter.prewarm(sessionRequest("session-2"));
      expect(warmed).toMatchObject({ sessionId: "session-2", turns: 0 });
      expect(yield* Ref.get(fake.turns)).toEqual([]);
      expect(yield* adapter.prewarm(sessionRequest("session-2"))).toEqual(warmed);
      expect(yield* Ref.get(fake.opened)).toHaveLength(1);
    }),
  );

  it.effect("closes every warm provider session when its own service scope closes", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDriver();
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(
        TessSubscriptionAdapter.layerWithDriver(fake.driver),
        scope,
      );
      const adapter = Context.get(context, TessSubscriptionAdapter.TessSubscriptionAdapter);

      yield* adapter.prewarm(sessionRequest("session-scoped"));
      expect(yield* Ref.get(fake.opened)).toHaveLength(1);
      expect(yield* Ref.get(fake.closed)).toBe(0);

      yield* Scope.close(scope, Exit.void);
      expect(yield* Ref.get(fake.closed)).toBe(1);
    }),
  );
});

describe("Tess subscription driver over the provider registry", () => {
  const registryDriver = (options: {
    readonly instances?: ReadonlyArray<TessSubscriptionAdapter.TessSubscriptionInstanceSummary>;
    readonly withTransport?: boolean;
  }) =>
    TessSubscriptionAdapter.createProviderRegistryDriver({
      resolveInstance: (instanceId) =>
        Effect.succeed(options.instances?.find((entry) => entry.instanceId === instanceId)),
      ...(options.withTransport === true
        ? {
            transport: {
              openSession: (_request) =>
                Effect.succeed({
                  stream: () => Stream.fromIterable([text("ok"), finish]),
                  close: Effect.void,
                }),
            },
          }
        : {}),
    });

  it.effect("names an unknown instance instead of starting anything", () =>
    Effect.gen(function* () {
      const driver = registryDriver({ instances: [{ ...instance, instanceId: "other" }] });
      const error = yield* driver
        .describe({ providerInstanceId: "claude-main", model: "claude-sonnet-4" })
        .pipe(Effect.flip);
      expect(error.code).toBe("instance_unknown");
    }),
  );

  it.effect("refuses a model the instance does not offer and an instance that is disabled", () =>
    Effect.gen(function* () {
      const driver = registryDriver({ instances: [instance] });
      const wrongModel = yield* driver
        .describe({ providerInstanceId: "claude-main", model: "gpt-9" })
        .pipe(Effect.flip);
      expect(wrongModel.code).toBe("model_unavailable");

      const disabled = registryDriver({ instances: [{ ...instance, enabled: false }] });
      const disabledError = yield* disabled
        .describe({ providerInstanceId: "claude-main", model: "claude-sonnet-4" })
        .pipe(Effect.flip);
      expect(disabledError.code).toBe("instance_disabled");
    }),
  );

  it.effect("says no transport is registered rather than reaching an endpoint itself", () =>
    Effect.gen(function* () {
      const driver = registryDriver({ instances: [instance] });
      const error = yield* driver.openSession(sessionRequest()).pipe(Effect.flip);
      expect(error.code).toBe("transport_unavailable");
      expect(error.detail).toContain("claude");
      const statusError = yield* driver
        .describe({ providerInstanceId: "claude-main", model: "claude-sonnet-4" })
        .pipe(Effect.flip);
      expect(statusError.code).toBe("transport_unavailable");
    }),
  );

  it.effect("opens the owner's CLI session through the registered transport", () =>
    Effect.gen(function* () {
      const driver = registryDriver({ instances: [instance], withTransport: true });
      const session = yield* driver.openSession(sessionRequest());
      const chunks = yield* session.stream({ text: "Hello." }).pipe(Stream.runCollect);
      expect([...chunks]).toEqual([text("ok"), finish]);
    }),
  );
});

describe("Tess subscription status", () => {
  it("reports ready only when the instance answered", () => {
    expect(
      TessSubscriptionAdapter.toSubscriptionStatus({
        providerInstanceId: "claude-main",
        model: "claude-sonnet-4",
        warmSessionCount: 1,
        described: instance,
        error: undefined,
      }),
    ).toEqual({
      providerInstanceId: "claude-main",
      model: "claude-sonnet-4",
      ready: true,
      detail: null,
      warmSessionCount: 1,
    });

    expect(
      TessSubscriptionAdapter.toSubscriptionStatus({
        providerInstanceId: "",
        model: "",
        warmSessionCount: 0,
        described: undefined,
        error: undefined,
      }),
    ).toMatchObject({
      ready: false,
      detail: expect.stringContaining("connected provider instance"),
    });
  });
});
