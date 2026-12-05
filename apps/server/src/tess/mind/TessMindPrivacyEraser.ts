import type { MindErasure, MindErasureResult } from "@t3tools/tess-kernel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { TessKernelService } from "../TessKernelService.ts";
import { TessPrivacyService, type TessEraseTarget } from "../TessPrivacyService.ts";
import { TessMindService } from "./TessMindService.ts";

const STORE_ID = "tess_mind";
const LABEL = "Tess's mind: graph, traits, skills, reviews, persona and event log";

const toErasure = (target: TessEraseTarget): MindErasure => ({
  ...(target.sessionId !== undefined ? { sessionIds: [target.sessionId] } : {}),
  ...(target.from !== undefined ? { from: Date.parse(target.from) } : {}),
  ...(target.to !== undefined ? { to: Date.parse(target.to) } : {}),
  tokens: target.tokens,
});

const count = (r: MindErasureResult) =>
  r.eventBodies +
  r.facts +
  r.entities +
  r.traits +
  r.reviews +
  r.skillEvidence +
  r.tokenRows +
  r.sceneEvents;

/**
 * Registers the mind with the privacy registry. Memories the mind traces to the incident by
 * session (which carry no token) are handed to the memory store, so they go too.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const privacy = yield* TessPrivacyService;
    const mind = yield* TessMindService;
    const kernel = yield* TessKernelService;
    yield* privacy.registerEraser({
      id: STORE_ID,
      label: LABEL,
      preview: (target) =>
        mind.previewErase(toErasure(target)).pipe(
          Effect.map((r) => ({
            storeId: STORE_ID,
            label: LABEL,
            itemCount: count(r) + r.memoryIds.length,
            detail: `${r.memoryIds.length} memories traced by session, plus derived facts, traits, skills and events`,
          })),
          Effect.orElseSucceed(() => ({
            storeId: STORE_ID,
            label: LABEL,
            itemCount: 0,
            detail: "Preview failed",
          })),
        ),
      erase: Effect.fn("TessMindPrivacyEraser.erase")(
        function* (target) {
          const r = yield* mind.erase(toErasure(target));
          // The memory store's erase also vacuums and checkpoints, so the mind's deleted pages
          // are zeroed on disk too, not just unlinked.
          const memories =
            r.memoryIds.length === 0 && target.tokens.length === 0
              ? 0
              : (yield* kernel.run((stores) =>
                  stores.memory.eraseIncident({
                    incidentId: target.incidentId,
                    ids: r.memoryIds,
                    tokens: target.tokens,
                  }),
                )).deleted;
          return {
            storeId: STORE_ID,
            label: LABEL,
            itemCount: count(r) + memories,
            detail: `Deleted ${memories} session memories and every mind row derived from or naming the incident`,
          };
        },
        Effect.orElseSucceed(() => ({
          storeId: STORE_ID,
          label: LABEL,
          itemCount: 0,
          detail: "Erase failed",
        })),
      ),
      verify: (target) =>
        mind.eraseRemaining(toErasure(target)).pipe(
          Effect.orElseSucceed(() => -1),
          Effect.map((left) => ({
            storeId: STORE_ID,
            passed: left === 0,
            detail:
              left === 0
                ? "No mind row holds the incident tokens or sessions"
                : left < 0
                  ? "Verification could not read the mind"
                  : `${left} mind rows still match`,
          })),
        ),
    });
  }),
);
