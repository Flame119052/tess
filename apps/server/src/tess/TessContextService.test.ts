import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessKernel from "./TessKernelService.ts";

const projectId = ProjectId.make("project:tess");
const threadId = ThreadId.make("thread:tess-runtime");

const layerKernel = TessKernel.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' }),
    ),
  ),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-context-" })),
  Layer.provide(NodeServices.layer),
);
const layerContextOnly = TessContextService.layer.pipe(
  Layer.provide(layerKernel),
  Layer.provide(
    Layer.mock(ThreadSearch)({
      searchThreads: () =>
        Effect.succeed({
          matches: [
            {
              threadId,
              projectId,
              title: "Tess runtime kernel",
              source: "title" as const,
            },
          ],
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService)({
      listShells: () =>
        Effect.succeed([
          {
            id: projectId,
            title: "T3 Code",
            workspaceRoot: "/work/t3code",
            archivedAt: null,
            repositoryIdentity: { repo: "Flame119052/t3code" },
          },
        ] as unknown as ReadonlyArray<never>),
    }),
  ),
);
const layerTest = Layer.mergeAll(layerContextOnly, layerKernel);

it.effect(
  "assembles memory, project, thread and recent transcript context within the voice budget",
  () =>
    Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      yield* kernel.run((stores) =>
        stores.memory.remember({
          text: "Krish's Tess runtime kernel lives in the T3 Code project",
          kind: "semantic",
          scope: "tess/owner",
          provenance: "test",
        }),
      );
      const contexts = yield* TessContextService.TessContextService;
      const assembled = yield* contexts.assemble({
        input: "the system I was talking about",
        messages: [
          { role: "user", content: "We were talking about the Tess runtime kernel" },
          { role: "assistant", content: "The runtime kernel in T3 Code." },
        ],
        providerInstanceId: "codex",
        model: "gpt-5",
      });
      expect(assembled.retentionOk).toBe(true);
      expect(assembled.memoryIds).toHaveLength(1);
      expect(assembled.projectIds).toEqual([projectId]);
      expect(assembled.threadIds).toEqual([threadId]);
      expect(assembled.text).toContain("Memory: Krish's Tess runtime kernel");
      expect(assembled.text).toContain("Project: T3 Code");
      expect(assembled.text).toContain("Thread: Tess runtime kernel");
      expect(assembled.text).toContain("Recent: Krish: We were talking");
      expect(Buffer.byteLength(assembled.text)).toBeLessThanOrEqual(1_200);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);
