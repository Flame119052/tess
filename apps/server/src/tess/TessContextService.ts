import type { TessTraceMessage } from "@t3tools/contracts";
import {
  ContextAssembler,
  DEFAULT_CONTEXT_POLICY,
  slotLabel,
  type MemorySubject,
} from "@t3tools/tess-kernel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ProjectService } from "../project/ProjectService.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { TessActivityAwarenessService } from "./TessActivityAwarenessService.ts";
import { TessKernelService } from "./TessKernelService.ts";
import { TessLiveAwarenessService } from "./TessLiveAwarenessService.ts";
import { TessProfileService } from "./TessProfileService.ts";
import { TessSessionArchiveService } from "./TessSessionArchiveService.ts";
import { TESS_OWNER_MEMORY_SCOPE } from "./TessMemoryService.ts";
import { TessMindService } from "./mind/TessMindService.ts";

export class TessContextError extends Schema.TaggedError<TessContextError>()("TessContextError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface TessAssembledContext {
  readonly text: string;
  readonly retentionOk: boolean;
  readonly memoryIds: ReadonlyArray<string>;
  readonly projectIds: ReadonlyArray<string>;
  readonly threadIds: ReadonlyArray<string>;
  readonly assemblyMs: number;
  readonly sourceBytes: number;
}

const stopWords = new Set([
  "the",
  "and",
  "that",
  "this",
  "what",
  "when",
  "where",
  "with",
  "about",
  "tess",
  "you",
  "your",
  "are",
  "was",
  "were",
  "have",
  "been",
  "for",
]);

export function searchText(input: string, transcript: ReadonlyArray<string>) {
  const source = [input, ...transcript.slice(-3)].join(" ").toLowerCase();
  const words = [
    ...new Set(
      (source.match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])
        .filter((word) => !stopWords.has(word))
        .slice(0, 10),
    ),
  ];
  return words.join(" ").slice(0, 240);
}

function transcriptLines(messages: ReadonlyArray<TessTraceMessage>, input: string) {
  const lines = messages.flatMap((message) =>
    typeof message.content === "string" && message.content.trim()
      ? [`${message.role === "user" ? "Krish" : "Tess"}: ${message.content.replace(/\s+/g, " ")}`]
      : [],
  );
  lines.push(`Krish: ${input.replace(/\s+/g, " ")}`);
  return lines.slice(-6).join(" | ");
}

function messageContentText(message: TessTraceMessage) {
  return typeof message.content === "string" ? message.content : "";
}

export class TessContextService extends Context.Service<
  TessContextService,
  {
    readonly assemble: (input: {
      readonly input: string;
      readonly messages: ReadonlyArray<TessTraceMessage>;
      readonly providerInstanceId: string;
      readonly model: string;
      readonly mode?: "voice" | "chat" | "briefing";
      readonly sessionId?: string;
      readonly speakerSubject?: MemorySubject;
    }) => Effect.Effect<TessAssembledContext>;
  }
>()("t3/tess/TessContextService") {}

export const emptyContext: TessAssembledContext = {
  text: "",
  retentionOk: false,
  memoryIds: [],
  projectIds: [],
  threadIds: [],
  assemblyMs: 0,
  sourceBytes: 0,
};

export const layer = Layer.effect(
  TessContextService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const threadSearch = yield* ThreadSearch;
    const projects = yield* ProjectService;
    const profiles = yield* TessProfileService;
    const live = yield* TessLiveAwarenessService;
    const archives = yield* TessSessionArchiveService;
    const activity = yield* TessActivityAwarenessService;
    const mind = yield* Effect.serviceOption(TessMindService);

    const assemble: TessContextService["Service"]["assemble"] = Effect.fn(
      "TessContextService.assemble",
    )(function* ({
      input,
      messages,
      providerInstanceId,
      model,
      mode = "voice",
      sessionId,
      speakerSubject = "owner",
    }) {
      const startedMs = yield* Clock.currentTimeMillis;
      const retentionOk = kernel.retentionOk(providerInstanceId, model);
      const isOwner = speakerSubject === "owner";
      const transcript = messages.map(messageContentText).filter((text) => text.trim().length > 0);
      const query = searchText(input, transcript);
      const hasQuery = query.length > 0;

      const memoryEffect = kernel
        .run((stores) => {
          const current = stores.genome.current();
          if (!isOwner) {
            return {
              current,
              memories: [],
              profileCard: "",
              contextBriefing: "",
              openProposals: 0,
            };
          }
          const forbidden = stores.personal
            .listNeverSay()
            .map((rule) => rule.phrase.toLocaleLowerCase("en-US"));
          const aliasEntities = stores.personal
            .listAliases()
            .filter(
              (alias) =>
                alias.subject === "owner" &&
                alias.scope === TESS_OWNER_MEMORY_SCOPE &&
                query.toLocaleLowerCase("en-US").includes(alias.phrase),
            )
            .map((alias) => alias.entityId)
            .slice(0, 4);
          const retrievalQuery = [query, ...aliasEntities].filter(Boolean).join(" ");
          const memories =
            retentionOk && hasQuery
              ? stores.memory
                  .recallAll({ query: retrievalQuery, limit: 100, subject: "owner" })
                  .filter(
                    (memory) =>
                      !forbidden.some((phrase) =>
                        memory.text.toLocaleLowerCase("en-US").includes(phrase),
                      ),
                  )
                  .slice(0, 4)
              : [];
          const profileCard = retentionOk
            ? stores.personal.profileCard(mode === "voice" ? 180 : 600).text
            : "";
          const contextBriefing = retentionOk
            ? (stores.dreams.latestContextBriefing({
                subject: "owner",
                scope: TESS_OWNER_MEMORY_SCOPE,
              })?.text ?? "")
            : "";
          return {
            current,
            memories,
            profileCard,
            contextBriefing,
            openProposals: stores.genome.inbox().length,
          };
        })
        .pipe(Effect.orElseSucceed(() => null));
      const threadsEffect =
        isOwner && hasQuery
          ? threadSearch
              .searchThreads({ query, limit: 3 })
              .pipe(Effect.orElseSucceed(() => ({ matches: [] })))
          : Effect.succeed({ matches: [] });
      const projectsEffect =
        isOwner && hasQuery
          ? projects.listShells().pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]);
      const profileEffect = isOwner
        ? profiles.get.pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);
      const liveEffect = isOwner
        ? live
            .contextSummary({ limit: mode === "voice" ? 3 : 5 })
            .pipe(Effect.orElseSucceed(() => ""))
        : Effect.succeed("");
      const previousSessionEffect =
        isOwner && messages.length === 0
          ? archives.latestSummary(sessionId).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null);
      const activityEffect =
        isOwner && retentionOk
          ? activity.status.pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null);

      const [
        kernelResult,
        threadResult,
        projectShells,
        ownerProfile,
        liveSummary,
        previousSession,
        activityStatus,
      ] = yield* Effect.all(
        [
          memoryEffect,
          threadsEffect,
          projectsEffect,
          profileEffect,
          liveEffect,
          previousSessionEffect,
          activityEffect,
        ],
        { concurrency: "unbounded" },
      );
      if (kernelResult === null) return emptyContext;
      // The mind's policy replaces plain keyword memories with budgeted, deduped slots; the
      // session_summary and dream_briefing slots fire on fresh session start only.
      const plan =
        retentionOk && Option.isSome(mind)
          ? yield* mind.value.contextPlan({
              input,
              windowText: transcript.slice(-8).join("\n"),
              mode,
              subject: speakerSubject,
              sessionStart: messages.length === 0,
              ...(sessionId !== undefined ? { sessionId } : {}),
              sessionSummary: isOwner ? previousSession : null,
              dreamBriefing: isOwner ? kernelResult.contextBriefing || null : null,
            })
          : null;
      const mindSources = (plan?.sources ?? []).filter(
        (source) => source.name !== slotLabel("now"),
      );
      const mindMemoryIds =
        plan?.decisions.flatMap((d) => (d.included && d.slot === "memories" ? [d.id] : [])) ?? [];

      const terms = new Set(query.split(/\s+/).filter(Boolean));
      const matchedProjects = projectShells
        .filter((project) => {
          if (project.archivedAt != null) return false;
          const haystack =
            `${project.title} ${project.workspaceRoot} ${project.repositoryIdentity?.canonicalKey ?? ""}`.toLowerCase();
          return [...terms].some((term) => haystack.includes(term));
        })
        .slice(0, 2);
      const projectById = new Map(projectShells.map((project) => [project.id, project] as const));
      const hitProjectIds = [...new Set(threadResult.matches.map((hit) => hit.projectId))].slice(
        0,
        2,
      );
      const selectedProjects = [
        ...matchedProjects,
        ...hitProjectIds.flatMap((id) => {
          const project = projectById.get(id);
          return project !== undefined && !matchedProjects.some((item) => item.id === id)
            ? [project]
            : [];
        }),
      ].slice(0, 2);

      const projectLines = selectedProjects.map(
        (project) =>
          `${project.title} (${project.repositoryIdentity?.canonicalKey ?? project.workspaceRoot})`,
      );
      const threadLines = threadResult.matches.map((hit) => {
        const project = projectById.get(hit.projectId);
        const snippet =
          "snippet" in hit && typeof hit.snippet === "string" ? `, ${hit.snippet}` : "";
        return `${hit.title} [${project?.title ?? hit.projectId}]${snippet}`;
      });
      const assembler = new ContextAssembler({
        genome: kernelResult.current.genome,
        genomeGeneration: kernelResult.current.genomeGeneration,
        retentionOk,
        project: selectedProjects[0]?.id ?? TESS_OWNER_MEMORY_SCOPE,
        ...(plan !== null || !isOwner ? { privateBlock: "" } : {}),
        ...(plan !== null
          ? {
              caps: {
                voice: DEFAULT_CONTEXT_POLICY.voiceTotalBytes,
                chat: DEFAULT_CONTEXT_POLICY.textTotalBytes,
              },
            }
          : {}),
        ownerProfile: !isOwner
          ? ""
          : [
              ownerProfile === null
                ? "Owner: Krish."
                : [
                    "Owner: Krish.",
                    ownerProfile.profile.preferredAnswerLength === null
                      ? null
                      : `Prefers ${ownerProfile.profile.preferredAnswerLength} answers.`,
                    ownerProfile.profile.tone === null
                      ? null
                      : `Preferred tone: ${ownerProfile.profile.tone}.`,
                    ...Object.entries(ownerProfile.profile.names).map(
                      ([name, meaning]) => `${name} means ${meaning}.`,
                    ),
                    ...ownerProfile.profile.vocabulary.map((word) => `Uses the word ${word}.`),
                    ...ownerProfile.profile.likes.map((like) => `Likes ${like}.`),
                    ...ownerProfile.profile.dislikes.map((dislike) => `Dislikes ${dislike}.`),
                  ]
                    .filter((line): line is string => line !== null)
                    .join(" "),
              kernelResult.profileCard,
            ]
              .filter(Boolean)
              .join("\n"),
        projectSummary: "",
        openProposals: kernelResult.openProposals,
      });
      const assembled = assembler.assemble({
        mode,
        retentionOk,
        memories: plan === null && isOwner ? kernelResult.memories : [],
        projects: plan === null && isOwner ? projectLines : [],
        threads: plan === null && isOwner ? threadLines : [],
        ...(plan === null ? { recentTranscript: transcriptLines(messages.slice(-8), input) } : {}),
        sources:
          plan !== null
            ? [
                ...mindSources,
                ...(isOwner
                  ? [
                      {
                        name: "Now",
                        text: activityStatus?.nowText?.replace(/^Now:\s*/, "") ?? "",
                        priority: 100,
                        budget:
                          mode === "voice"
                            ? DEFAULT_CONTEXT_POLICY.slots.now.voiceBytes
                            : DEFAULT_CONTEXT_POLICY.slots.now.textBytes,
                      },
                    ]
                  : []),
              ]
            : [
                {
                  name: "Precomputed context",
                  text: isOwner ? kernelResult.contextBriefing : "",
                  priority: 70,
                  budget: mode === "voice" ? 100 : 360,
                },
                {
                  name: "Now",
                  text: isOwner ? (activityStatus?.nowText?.replace(/^Now:\s*/, "") ?? "") : "",
                  priority: 100,
                  budget: mode === "voice" ? 80 : 200,
                },
                {
                  name: "Recent activity",
                  text: !isOwner || mode === "voice" ? "" : (activityStatus?.recentText ?? ""),
                  priority: 70,
                  budget: mode === "voice" ? 0 : 300,
                },
                {
                  name: "Previous session",
                  text: isOwner ? (previousSession ?? "") : "",
                  priority: 90,
                  budget: mode === "voice" ? 140 : 320,
                },
                {
                  name: "Live activity",
                  text: isOwner ? liveSummary : "",
                  priority: 80,
                  budget: mode === "voice" ? 100 : 240,
                },
              ],
      });
      const text = [assembled.privateBlock, assembled.tail].filter(Boolean).join("\n");
      const finishedMs = yield* Clock.currentTimeMillis;
      return {
        text,
        retentionOk,
        assemblyMs: Math.max(0, finishedMs - startedMs),
        sourceBytes: Buffer.byteLength(text),
        memoryIds: plan === null ? kernelResult.memories.map((memory) => memory.id) : mindMemoryIds,
        projectIds: selectedProjects.map((project) => project.id),
        threadIds: threadResult.matches.map((hit) => hit.threadId),
      } satisfies TessAssembledContext;
    });

    return TessContextService.of({ assemble });
  }),
);
