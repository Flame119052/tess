import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ServerSettings from "../serverSettings.ts";
import * as TessIntentDecisionService from "./TessIntentDecisionService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

const withDecisions = <A, E, R>(
  body: (fixture: {
    readonly decide: TessIntentDecisionService.TessIntentDecisionService["Service"]["decide"];
    readonly prompts: Ref.Ref<ReadonlyArray<string>>;
    readonly tracesPath: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-intent-" });
    const tracesPath = `${directory}/traces.jsonl`;
    const prompts = yield* Ref.make<ReadonlyArray<string>>([]);
    const fakeModel = Layer.succeed(TessIntentDecisionService.TessIntentModel, {
      judge: (input) =>
        Ref.update(prompts, (current) => [...current, input.prompt]).pipe(
          Effect.as({
            text: input.prompt.endsWith('Input: "Tess\'s wake word is bad"')
              ? '{"decision":"ignore","reason":"about Tess, not a request","confidence":0.95}'
              : input.prompt.endsWith('Input: "Tess, check the build"')
                ? '{"decision":"act","reason":"direct request to Tess","confidence":0.98}'
                : '{"decision":"ask","reason":"unclear fragment","confidence":0.61}',
            model: "fake-intent-model",
          }),
        ),
    });
    const layer = TessIntentDecisionService.layer.pipe(
      Layer.provide(fakeModel),
      Layer.provide(
        Layer.succeed(TessContextService.TessContextService, {
          assemble: () =>
            Effect.succeed({
              text: "Project: t3code",
              retentionOk: true,
              memoryIds: [],
              projectIds: [],
              threadIds: [],
              assemblyMs: 0,
              sourceBytes: 0,
            }),
        }),
      ),
      Layer.provide(TessTraceRecorder.layerWithPath(tracesPath)),
      Layer.provide(
        ServerSettings.layerTest({
          tessRuntime: {
            enabled: true,
            baseUrl: "https://api.test/v1",
            model: "test-model",
          },
        }),
      ),
    );
    const context = yield* Layer.build(layer);
    const service = yield* TessIntentDecisionService.TessIntentDecisionService.pipe(
      Effect.provide(context),
    );
    return yield* body({ decide: service.decide, prompts, tracesPath }).pipe(
      Effect.provide(context),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("decides about-Tess, to-Tess, and unclear speech with a fake model", () =>
  withDecisions(({ decide, prompts, tracesPath }) =>
    Effect.gen(function* () {
      const about = yield* decide({
        input: "Tess's wake word is bad",
        transcript: [],
        wakeWordDetected: false,
      });
      const to = yield* decide({
        input: "Tess, check the build",
        transcript: [],
        wakeWordDetected: true,
      });
      const unclear = yield* decide({
        input: "the system I was talking about",
        transcript: [],
        wakeWordDetected: false,
      });
      expect(about).toMatchObject({ decision: "ignore", reason: "about Tess, not a request" });
      expect(to).toMatchObject({ decision: "act", reason: "direct request to Tess" });
      expect(unclear).toMatchObject({ decision: "ask", reason: "unclear fragment" });
      const seenPrompts = yield* Ref.get(prompts);
      expect(seenPrompts).toHaveLength(3);
      expect(seenPrompts[0]).toContain("Tess's wake word is bad");
      expect(seenPrompts[0]).toContain("about Tess, not a request");
      const fs = yield* FileSystem.FileSystem;
      const trace = yield* fs.readFileString(tracesPath);
      expect(trace.match(/Tess intent decision/g)).toHaveLength(3);
      expect(trace).toContain("fake-intent-model");
      expect(trace).toContain('\\"decision\\":\\"ignore\\"');
    }),
  ),
);
