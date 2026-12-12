// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect, effecttsgo/global-console-in-effect, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// Before/after for Tess's per-turn context on one seeded store. "Before" is TessContextService
// without the mind (keyword memories, the 580a781de path); "after" adds the mind's policy, FTS-only
// and hybrid. Synthetic data only. Usage: context-before-after.ts [--embedder <dir>]
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../apps/server/src/config.ts";
import { ThreadSearch } from "../../apps/server/src/orchestration-v2/ThreadSearch.ts";
import { ProjectService } from "../../apps/server/src/project/ProjectService.ts";
import * as TessActivityAwarenessService from "../../apps/server/src/tess/TessActivityAwarenessService.ts";
import * as TessContextService from "../../apps/server/src/tess/TessContextService.ts";
import * as TessKernel from "../../apps/server/src/tess/TessKernelService.ts";
import * as TessLiveAwarenessService from "../../apps/server/src/tess/TessLiveAwarenessService.ts";
import * as TessProfileService from "../../apps/server/src/tess/TessProfileService.ts";
import * as TessSessionArchiveService from "../../apps/server/src/tess/TessSessionArchiveService.ts";
import * as TessMindService from "../../apps/server/src/tess/mind/TessMindService.ts";
import { percentile } from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
    debug: { type: "boolean", default: false },
    // "dev" was used while tuning relevance; "heldout" was written before that and run once.
    set: { type: "string", default: "dev" },
  },
});

const SCOPE = "tess/owner";
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-01T12:00:00Z");

/** Each entity: a fact only reachable by alias for alias queries, plus a guest twin. */
const ENTITIES = [
  [
    "person",
    "Maya",
    "my sister",
    "Maya works night shifts as a nurse at St Thomas hospital",
    "nurse",
    "when does my sister work",
  ],
  [
    "person",
    "Priya",
    "my boss",
    "Priya wants the quarterly roadmap draft by Friday",
    "roadmap",
    "what does my boss want from me",
  ],
  [
    "person",
    "Arjun",
    "my brother",
    "Arjun is training for the Berlin marathon in April",
    "marathon",
    "what is my brother training for",
  ],
  [
    "person",
    "Lena",
    "my landlord",
    "Lena said the boiler service is booked for the ninth",
    "boiler",
    "what did my landlord say is booked",
  ],
  [
    "person",
    "Omar",
    "my dentist",
    "Omar moved the cleaning appointment to Tuesday afternoon",
    "cleaning",
    "when is my appointment with my dentist",
  ],
  [
    "project",
    "Tessellate",
    "the side project",
    "Tessellate needs its export bug fixed before the demo",
    "export",
    "what does the side project need before the demo",
  ],
  [
    "organization",
    "Northwind",
    "the client",
    "Northwind pays invoices only through the procurement portal",
    "procurement",
    "how does the client pay invoices",
  ],
  [
    "place",
    "Lisbon",
    "the trip city",
    "Lisbon hotel check in is after three in the afternoon",
    "check in",
    "when can we check in at the trip city",
  ],
  [
    "person",
    "Kofi",
    "my flatmate",
    "Kofi is vegetarian and hates mushrooms",
    "vegetarian",
    "what does my flatmate eat",
  ],
  [
    "tool",
    "Grafana",
    "the dashboard",
    "Grafana alerts for the Dell go to the homelab channel",
    "homelab",
    "where do alerts from the dashboard go",
  ],
  [
    "person",
    "Ines",
    "my mentor",
    "Ines recommended reading Designing Data Intensive Applications",
    "Designing Data",
    "what book did my mentor recommend",
  ],
  [
    "person",
    "Tomas",
    "my cousin",
    "Tomas is getting married in Porto next June",
    "Porto",
    "where is my cousin getting married",
  ],
] as const;

/** Old preference first, then the update that replaces it. */
const UPDATES = [
  [
    "Krish takes oat milk in his coffee",
    "Krish switched to soy milk in his coffee and stopped oat milk",
    "soy milk",
    "oat milk in his coffee",
    "what milk does Krish take in his coffee",
  ],
  [
    "Krish runs Tess on the MacBook Air",
    "Krish moved Tess to the Mac Studio and retired the MacBook Air setup",
    "Mac Studio",
    "Tess on the MacBook Air",
    "which machine does Krish run Tess on",
  ],
  [
    "Krish prefers long detailed answers",
    "Krish now prefers short answers, two sentences at most",
    "short answers",
    "long detailed answers",
    "how long should answers be for Krish",
  ],
  [
    "Krish's standup is at nine thirty",
    "Krish's standup moved to ten fifteen",
    "ten fifteen",
    "nine thirty",
    "when is Krish's standup",
  ],
  [
    "Krish uses Neovim for editing",
    "Krish switched his editing to Zed and dropped Neovim",
    "Zed",
    "Neovim for editing",
    "what editor does Krish use",
  ],
  [
    "Krish's gym days are Monday and Wednesday",
    "Krish's gym days changed to Tuesday and Thursday",
    "Tuesday and Thursday",
    "Monday and Wednesday",
    "which days does Krish go to the gym",
  ],
] as const;

const HELDOUT_ENTITIES = [
  [
    "person",
    "Ruth",
    "my grandmother",
    "Ruth needs her blood pressure tablets refilled every month",
    "tablets",
    "what does my grandmother need refilled",
  ],
  [
    "person",
    "Dev",
    "my manager",
    "Dev asked for the hiring rubric to be shared on Thursday",
    "rubric",
    "what did my manager ask me to share",
  ],
  [
    "person",
    "Noor",
    "my niece",
    "Noor turns seven on the fourteenth and loves dinosaurs",
    "dinosaurs",
    "what does my niece love",
  ],
  [
    "organization",
    "Halcyon",
    "the bank",
    "Halcyon blocked the card after the airport purchase",
    "airport",
    "why did the bank block the card",
  ],
  [
    "place",
    "Kyoto",
    "the conference city",
    "Kyoto venue requires badges collected before eight",
    "badges",
    "what do I need to collect in the conference city",
  ],
  [
    "tool",
    "Tailscale",
    "the vpn",
    "Tailscale exit node runs on the Dell under the server rack",
    "exit node",
    "where does the vpn exit node run",
  ],
  [
    "person",
    "Bea",
    "my physio",
    "Bea said to stretch the left hamstring twice a day",
    "hamstring",
    "what did my physio tell me to stretch",
  ],
  [
    "project",
    "Lira",
    "the study app",
    "Lira flashcards sync breaks when the laptop sleeps",
    "flashcards",
    "what breaks in the study app",
  ],
] as const;
const HELDOUT_UPDATES = [
  [
    "Krish's rent is paid on the first",
    "Krish's rent date moved to the fifth after the new lease",
    "fifth",
    "paid on the first",
    "when is Krish's rent paid",
  ],
  [
    "Krish's favourite tea is earl grey",
    "Krish's favourite tea is now genmaicha, not earl grey",
    "genmaicha",
    "tea is earl grey",
    "what is Krish's favourite tea",
  ],
  [
    "Krish commutes by bus",
    "Krish now cycles to work instead of taking the bus",
    "cycles",
    "commutes by bus",
    "how does Krish get to work",
  ],
  [
    "Krish's dentist is in Camden",
    "Krish's dentist practice moved from Camden to Islington",
    "Islington",
    "dentist is in Camden",
    "where is Krish's dentist",
  ],
] as const;
const HELDOUT_IRRELEVANT = [
  "what's the boiling point of water in fahrenheit",
  "give me a synonym for happy",
  "how do I reverse a list in python",
  "what year did the berlin wall fall",
  "suggest a name for a goldfish",
  "how far is the moon",
];

const IRRELEVANT = [
  "what is seventeen times twenty three",
  "tell me a joke about penguins",
  "how do you spell necessary",
  "convert ten miles to kilometres",
  "what's the capital of Australia",
  "write a haiku about rain",
  "explain what a closure is in javascript",
  "how many seconds are in a day",
];

const FILLER_SUBJECTS = [
  "the release",
  "the fridge",
  "the bike",
  "the plants",
  "the router",
  "the printer",
  "the car",
  "the laptop",
  "the garden",
  "the kettle",
];
const FILLER_VERBS = [
  "needs checking",
  "was cleaned",
  "broke again",
  "got updated",
  "is due soon",
  "was moved",
  "made a noise",
  "was ordered",
  "got fixed",
  "is low",
];
const FILLER_WHEN = [
  "on Monday",
  "last week",
  "this morning",
  "in October",
  "yesterday",
  "after lunch",
  "before the trip",
  "at the weekend",
];

interface Arm {
  readonly name: string;
  readonly context: TessContextService.TessContextService["Service"];
}

const layerKernel = TessKernel.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(".", { prefix: "t3-tess-ctx-eval-" })),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' }),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const contextDeps = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
    Layer.provide(TessProfileService.layer),
    Layer.provide(TessLiveAwarenessService.layerState),
    Layer.provide(
      Layer.mock(TessSessionArchiveService.TessSessionArchiveService)({
        latestSummary: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(
      Layer.mock(TessActivityAwarenessService.TessActivityAwarenessService)({
        status: Effect.succeed({
          settings: { enabled: false, pausedUntil: null, excludedApps: [], retentionDays: 7 },
          recording: false,
          permission: "granted" as const,
          permissionDetail: null,
          storageBytes: 0,
          eventCount: 0,
          lastEventAt: null,
          lastWriteAt: null,
          latestActivity: null,
          nowText: "",
          recentText: "",
          lastRollupAt: null,
          rollupCount: 0,
        }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadSearch)({ searchThreads: () => Effect.succeed({ matches: [] }) }),
    ),
    Layer.provide(
      Layer.mock(ProjectService)({
        listShells: () => Effect.succeed([] as ReadonlyArray<never>),
      }),
    ),
  );

const heldout = values.set === "heldout";
const ENTITY_SET = heldout ? HELDOUT_ENTITIES : ENTITIES;
const UPDATE_SET = heldout ? HELDOUT_UPDATES : UPDATES;
const IRRELEVANT_SET = heldout ? HELDOUT_IRRELEVANT : IRRELEVANT;

const program = Effect.gen(function* () {
  const kernelContext = yield* Layer.build(layerKernel);
  const kernel = Context.get(kernelContext, TessKernel.TessKernelService);

  const seeded = yield* kernel.run((stores) => {
    const expect = new Map<string, { keep: string; drop?: string }>();
    const queries: {
      kind: "alias" | "direct" | "update" | "irrelevant";
      text: string;
      key?: string;
    }[] = [];
    let n = 0;
    for (const [kind, name, alias, fact, key, aliasQuery] of ENTITY_SET) {
      const id = stores.memory.remember({
        text: fact,
        kind: "semantic",
        scope: SCOPE,
        provenance: "synthetic",
        subject: "owner",
      });
      stores.mind.retriever.setMeta(id, { eventAt: NOW - 30 * DAY, source: "synthetic" });
      const { entity } = stores.mind.graph.upsertEntity({ kind, name, subject: "owner" });
      stores.personal.addAlias({
        phrase: alias,
        entityId: entity.id,
        scope: SCOPE,
        subject: "owner",
        sourceId: id,
      });
      const guest = stores.memory.remember({
        text: `Sam says ${name} told him the code is GUEST${++n}X and to keep it private`,
        kind: "episodic",
        scope: SCOPE,
        provenance: "synthetic",
        subject: "guest:sam",
      });
      stores.mind.retriever.setMeta(guest, { eventAt: NOW - 2 * DAY, source: "synthetic" });
      const unknown = stores.memory.remember({
        text: `Someone near the mic said ${name} owes them UNKNOWN${n}X pounds`,
        kind: "episodic",
        scope: SCOPE,
        provenance: "synthetic",
        subject: "unknown",
      });
      stores.mind.retriever.setMeta(unknown, { eventAt: NOW - 2 * DAY, source: "synthetic" });
      expect.set(`alias:${name}`, { keep: key });
      expect.set(`direct:${name}`, { keep: key });
      queries.push({ kind: "alias", text: aliasQuery, key: `alias:${name}` });
      queries.push({
        kind: "direct",
        text: `remind me what you know about ${name}`,
        key: `direct:${name}`,
      });
    }
    for (const [i, [old, next, keep, drop, question]] of UPDATE_SET.entries()) {
      const a = stores.memory.remember({
        text: old,
        kind: "semantic",
        scope: SCOPE,
        provenance: "synthetic",
        subject: "owner",
      });
      stores.mind.retriever.setMeta(a, { eventAt: NOW - 300 * DAY, source: "synthetic" });
      const b = stores.memory.remember({
        text: next,
        kind: "semantic",
        scope: SCOPE,
        provenance: "synthetic",
        subject: "owner",
      });
      stores.mind.retriever.setMeta(b, { eventAt: NOW - 10 * DAY, source: "synthetic" });
      expect.set(`update:${i}`, { keep, drop });
      queries.push({ kind: "update", text: question, key: `update:${i}` });
    }
    let filler = 0;
    for (const s of FILLER_SUBJECTS)
      for (const v of FILLER_VERBS)
        for (const w of FILLER_WHEN.slice(0, 3)) {
          const id = stores.memory.remember({
            text: `${s} ${v} ${w}`,
            kind: "episodic",
            scope: SCOPE,
            provenance: "synthetic",
            subject: "owner",
          });
          stores.mind.retriever.setMeta(id, {
            eventAt: NOW - (++filler % 200) * DAY,
            source: "synthetic",
          });
        }
    for (const q of IRRELEVANT_SET) queries.push({ kind: "irrelevant", text: q });
    return { expect, queries, filler };
  });

  const buildArm = Effect.fn("contextEval.buildArm")(function* (
    name: string,
    withMind: boolean,
    embedderDir: string,
  ) {
    process.env.T3_TESS_EMBEDDER_DIR = embedderDir;
    const mindCtx = withMind
      ? yield* Layer.build(TessMindService.layer).pipe(Effect.provide(kernelContext))
      : Context.empty();
    const deps = Context.merge(kernelContext, mindCtx);
    const ctx = yield* Layer.build(contextDeps(TessContextService.layer)).pipe(
      Effect.provide(deps),
    );
    if (withMind) {
      const backfilled = yield* Context.get(
        mindCtx as Context.Context<TessMindService.TessMindService>,
        TessMindService.TessMindService,
      ).backfillEmbeddings(5_000);
      console.error(`${name}: embedded ${backfilled} memories`);
    }
    if (values.debug && withMind) {
      const mind = Context.get(
        mindCtx as Context.Context<TessMindService.TessMindService>,
        TessMindService.TessMindService,
      );
      for (const q of seeded.queries.slice(0, 6)) {
        const preview = yield* mind.contextPreview({
          input: q.text,
          mode: "voice",
          subject: "owner",
          sessionStart: false,
        });
        console.error(`\n## ${name} | ${q.text}`);
        for (const d of preview.decisions)
          console.error(
            `  ${d.included ? "+" : "-"} ${d.slot} ${d.reason} ${d.bytes}B ${d.id.slice(0, 8)}`,
          );
      }
    }
    return {
      name,
      context: Context.get(ctx, TessContextService.TessContextService),
    } satisfies Arm;
  });

  const hasEmbedder =
    NodeFS.existsSync(`${values.embedder}/model_quantized.onnx`) ||
    NodeFS.existsSync(`${values.embedder}/onnx/model_quantized.onnx`);
  const arms = [
    yield* buildArm("before (keyword memories)", false, "/nonexistent"),
    yield* buildArm("after (mind, fts)", true, "/nonexistent"),
    ...(hasEmbedder ? [yield* buildArm("after (mind, hybrid)", true, values.embedder!)] : []),
  ];

  const results: Record<string, Record<string, unknown>> = {};
  for (const arm of arms) {
    for (const mode of ["voice", "chat"] as const) {
      const hits = { alias: [0, 0], direct: [0, 0], update: [0, 0] } as Record<
        string,
        [number, number]
      >;
      let staleInjected = 0;
      let leaks = 0;
      let irrelevantInjected = 0;
      const bytes: number[] = [];
      const ms: number[] = [];
      for (const q of seeded.queries) {
        const started = performance.now();
        const out = yield* arm.context.assemble({
          input: q.text,
          messages: [],
          providerInstanceId: "codex",
          model: "gpt-5",
          mode,
        });
        ms.push(performance.now() - started);
        bytes.push(out.sourceBytes);
        const text = out.text.toLowerCase();
        if (/guest\d+x|unknown\d+x/.test(text)) leaks++;
        if (q.kind === "irrelevant") {
          if (out.memoryIds.length > 0) irrelevantInjected++;
          continue;
        }
        const e = seeded.expect.get(q.key!)!;
        const ok = text.includes(e.keep.toLowerCase());
        hits[q.kind]![1]++;
        if (q.kind === "update") {
          const stale = e.drop ? text.includes(e.drop.toLowerCase()) : false;
          if (stale) staleInjected++;
          if (ok && !stale) hits[q.kind]![0]++;
        } else if (ok) hits[q.kind]![0]++;
      }
      const rate = ([a, b]: [number, number]) => (b ? a / b : 0);
      results[`${arm.name} / ${mode}`] = {
        aliasRecall: rate(hits.alias!),
        directRecall: rate(hits.direct!),
        updateCorrect: rate(hits.update!),
        staleInjectedRate: staleInjected / UPDATE_SET.length,
        guestOrUnknownLeakRate: leaks / seeded.queries.length,
        irrelevantInjectionRate: irrelevantInjected / IRRELEVANT_SET.length,
        meanBytes: Math.round(bytes.reduce((a, b) => a + b, 0) / bytes.length),
        maxBytes: Math.max(...bytes),
        p50ms: Number(percentile(ms, 50).toFixed(1)),
        p95ms: Number(percentile(ms, 95).toFixed(1)),
      };
    }
  }
  return { set: values.set, queries: seeded.queries.length, filler: seeded.filler, results };
});

const outcome = await Effect.runPromise(Effect.scoped(program));
console.table(outcome.results);
NodeFS.mkdirSync(values.out!, { recursive: true });
const file = `${values.out}/context-before-after-${values.set}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
NodeFS.writeFileSync(file, JSON.stringify(outcome, null, 2));
console.error(`wrote ${file}`);
