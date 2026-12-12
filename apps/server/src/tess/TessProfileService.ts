import {
  type TessOwnerProfile,
  type TessProfileEvent,
  type TessProfileUpdateRequest,
  type TessStoredOwnerProfile,
} from "@t3tools/contracts";
import { containsSecretLike, type OwnerProfile } from "@t3tools/tess-kernel";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TessKernelService } from "./TessKernelService.ts";

export class TessProfileError extends Schema.TaggedError<TessProfileError>()("TessProfileError", {
  code: Schema.Literals(["kernel_unavailable", "secret_detected", "operation_failed"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const emptyProfile: TessOwnerProfile = {
  preferredAnswerLength: null,
  tone: null,
  names: {},
  vocabulary: [],
  likes: [],
  dislikes: [],
};

const storedOut = (stored: {
  readonly profile: OwnerProfile;
  readonly revision: number;
  readonly updatedAt: number;
}): TessStoredOwnerProfile => ({
  profile: { ...emptyProfile, ...stored.profile },
  revision: stored.revision,
  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(stored.updatedAt)),
});

const profileStrings = (profile: TessProfileUpdateRequest) => [
  ...(profile.tone !== undefined && profile.tone !== null ? [profile.tone] : []),
  ...Object.entries(profile.names ?? {}).flat(),
  ...(profile.vocabulary ?? []),
  ...(profile.likes ?? []),
  ...(profile.dislikes ?? []),
];

const rejectSecrets = (fields: ReadonlyArray<string>) =>
  fields.some(containsSecretLike)
    ? Effect.fail(
        new TessProfileError({
          code: "secret_detected",
          detail: "That looks like a secret, so Tess will not keep it in the owner profile.",
        }),
      )
    : Effect.void;

const normalizeRememberedText = (input: string) =>
  input
    .replace(/^\s*(?:remember(?: that)?|note that)[:\s]+/i, "")
    .replace(/\s+/g, " ")
    .trim();

function learnedPatch(input: string): Partial<TessOwnerProfile> | null {
  const correction = input.match(/^\s*(?:no|actually),?\s+i meant\s+([^.!?\n]{2,120})/i);
  if (correction?.[1]) {
    return { vocabulary: [correction[1].trim()] };
  }
  if (!/^\s*(?:remember(?: that)?|note that)\b/i.test(input)) return null;
  const text = normalizeRememberedText(input);
  const patch: {
    preferredAnswerLength?: TessOwnerProfile["preferredAnswerLength"];
    tone?: string;
    names?: Record<string, string>;
    vocabulary?: string[];
    likes?: string[];
    dislikes?: string[];
  } = {};
  const length = text.match(
    /\b(?:i\s+)?prefer\s+(short|concise|brief|balanced|detailed|long)\s+answers?\b/i,
  );
  if (length?.[1]) {
    const value = length[1].toLowerCase();
    patch.preferredAnswerLength =
      value === "short" || value === "concise" || value === "brief"
        ? "short"
        : value === "detailed" || value === "long"
          ? "detailed"
          : "balanced";
  }
  const tone =
    text.match(/\bprefer\s+(?:a\s+)?(direct|warm|casual|formal|concise|plain)\s+tone\b/i) ??
    text.match(/\bbe\s+more\s+(direct|warm|casual|formal|concise|plain)\b/i);
  if (tone?.[1]) patch.tone = tone[1].toLowerCase();
  const called = text.match(
    /\bi\s+call\s+(?:the\s+)?([\p{L}\p{N} _-]{2,60}?)\s+(?:to\s+)?([\p{L}\p{N}_-]{2,30})(?:[.!?]|$)/iu,
  );
  if (called?.[1] && called[2]) {
    patch.names = { [called[1].trim()]: called[2].trim() };
    patch.vocabulary = [...(patch.vocabulary ?? []), called[2].trim()];
  }
  const like = text.match(/\bi\s+(?:really\s+)?like\s+([^.!?\n]{2,120})/i);
  if (like?.[1]) patch.likes = [like[1].trim()];
  const dislike = text.match(
    /\bi\s+(?:do not|don't|hate|dislike)\s+(?:like\s+)?([^.!?\n]{2,120})/i,
  );
  if (dislike?.[1]) patch.dislikes = [dislike[1].trim()];
  return Object.keys(patch).length > 0 ? patch : null;
}

export class TessProfileService extends Context.Service<
  TessProfileService,
  {
    readonly get: Effect.Effect<TessStoredOwnerProfile, TessProfileError>;
    readonly update: (
      input: TessProfileUpdateRequest,
    ) => Effect.Effect<TessStoredOwnerProfile, TessProfileError>;
    readonly reset: Effect.Effect<TessStoredOwnerProfile, TessProfileError>;
    readonly learn: (input: {
      readonly input: string;
    }) => Effect.Effect<TessStoredOwnerProfile | null, TessProfileError>;
    readonly events: Stream.Stream<TessProfileEvent>;
  }
>()("t3/tess/TessProfileService") {}

export const layer = Layer.effect(
  TessProfileService,
  Effect.gen(function* () {
    const kernel = yield* TessKernelService;
    const events = yield* PubSub.unbounded<TessProfileEvent>();
    const run = <A>(operation: Parameters<typeof kernel.run<A>>[0]) =>
      kernel.run(operation).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- A kernel failure can contain private profile fields.
            new TessProfileError({
              code: "kernel_unavailable",
              detail: "Tess's local owner profile is unavailable.",
            }),
        ),
      );
    const publish = (reason: TessProfileEvent["reason"], profile: TessStoredOwnerProfile) =>
      PubSub.publish(events, {
        type: "profile_changed",
        reason,
        profile,
      } satisfies TessProfileEvent).pipe(Effect.ignore);

    const get: TessProfileService["Service"]["get"] = Effect.gen(function* () {
      return storedOut(yield* run((stores) => stores.profile.current()));
    }).pipe(Effect.withSpan("TessProfileService.get"));

    const update: TessProfileService["Service"]["update"] = Effect.fn("TessProfileService.update")(
      function* (input) {
        yield* rejectSecrets(profileStrings(input));
        const current = yield* get;
        const next: TessOwnerProfile = {
          preferredAnswerLength:
            input.preferredAnswerLength === undefined
              ? current.profile.preferredAnswerLength
              : input.preferredAnswerLength,
          tone: input.tone === undefined ? current.profile.tone : input.tone,
          names: input.names === undefined ? current.profile.names : input.names,
          vocabulary:
            input.vocabulary === undefined ? current.profile.vocabulary : input.vocabulary,
          likes: input.likes === undefined ? current.profile.likes : input.likes,
          dislikes: input.dislikes === undefined ? current.profile.dislikes : input.dislikes,
        };
        const stored = storedOut(yield* run((stores) => stores.profile.replace(next)));
        yield* publish("updated", stored);
        return stored;
      },
    );

    const reset: TessProfileService["Service"]["reset"] = Effect.gen(function* () {
      const stored = storedOut(yield* run((stores) => stores.profile.reset()));
      yield* publish("reset", stored);
      return stored;
    }).pipe(Effect.withSpan("TessProfileService.reset"));

    const learn: TessProfileService["Service"]["learn"] = Effect.fn("TessProfileService.learn")(
      function* ({ input }) {
        const patch = learnedPatch(input);
        if (patch === null) return null;
        yield* rejectSecrets(profileStrings(patch));
        const stored = storedOut(yield* run((stores) => stores.profile.update(patch)));
        yield* publish("learned", stored);
        return stored;
      },
    );

    return TessProfileService.of({
      get,
      update,
      reset,
      learn,
      events: Stream.fromPubSub(events),
    });
  }),
);
