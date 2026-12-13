import * as Equal from "effect/Equal";

import type { ModelSelection, ProviderDriverKind, ServerProviderModel } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";

import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { hasExplicitComposerModelSelection } from "../../lib/chatThreadActions";
import { getComposerProviderState } from "./composerProviderState";

type DraftModelState = Pick<
  ComposerThreadDraftState,
  "activeProvider" | "modelSelectionByProvider" | "modelSelectionExplicit"
>;

export type AutomaticDraftModelTransfer =
  | { readonly type: "none" }
  | { readonly type: "write" | "keep"; readonly selection: ModelSelection }
  | { readonly type: "refuse" };

export function explicitDraftModelPin(
  draft: DraftModelState | null | undefined,
): ModelSelection | undefined {
  if (!hasExplicitComposerModelSelection(draft)) return undefined;
  const activeProvider = draft?.activeProvider;
  return activeProvider !== null && activeProvider !== undefined
    ? draft?.modelSelectionByProvider[activeProvider]
    : undefined;
}

/** An automatic move may seed the shown model, but it may not rewrite the user's explicit pick. */
export function planAutomaticDraftModelTransfer(input: {
  readonly draft: DraftModelState | null | undefined;
  readonly moved: boolean;
  readonly selection: ModelSelection | null;
  /** Normalizes a pin to what its provider would dispatch now; null means unavailable there. */
  readonly normalizeExplicitPin?: (pin: ModelSelection) => ModelSelection | null;
}): AutomaticDraftModelTransfer {
  const { draft, moved, selection } = input;
  if (!moved || selection === null) return { type: "none" };
  const pinned = explicitDraftModelPin(draft);
  if (pinned === undefined) return { type: "write", selection };
  const effectivePin = input.normalizeExplicitPin ? input.normalizeExplicitPin(pinned) : pinned;
  return effectivePin !== null && Equal.equals(effectivePin, selection)
    ? { type: "keep", selection }
    : { type: "refuse" };
}

/** The selection a provider would dispatch for this stored pick on its own catalog. */
export function modelSelectionForProviderDispatch(input: {
  readonly provider: ProviderDriverKind;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly selection: ModelSelection;
}): ModelSelection {
  const options = getComposerProviderState({
    provider: input.provider,
    model: input.selection.model,
    models: input.models,
    modelOptions: input.selection.options,
  }).modelOptionsForDispatch;
  return createModelSelection(input.selection.instanceId, input.selection.model, options);
}

export function expectedComposerSelectionMatches(
  expected: {
    readonly provider: ProviderDriverKind;
    readonly modelSelection: ModelSelection;
  } | null,
  actual:
    | {
        readonly provider: ProviderDriverKind;
        readonly modelSelection: ModelSelection;
      }
    | null
    | undefined,
) {
  if (expected === null) return true;
  if (!actual) return false;
  return (
    actual.provider === expected.provider &&
    Equal.equals(actual.modelSelection, expected.modelSelection)
  );
}
