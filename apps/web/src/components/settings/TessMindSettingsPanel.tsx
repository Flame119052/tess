import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  actOnTessDream,
  decideTessMindReview,
  decideTessMindTrait,
  decideTessRsiProposal,
  editTessRuntimeMemory,
  forgetTessRuntimeMemory,
  getTessDream,
  getTessMindGraph,
  getTessMindSettings,
  getTessMindWeekly,
  getTessPersonalMemory,
  getTessRsiApprovalPage,
  listTessDreams,
  listTessMindReviews,
  listTessMindTraits,
  listTessRuntimeMemories,
  pinTessRuntimeMemory,
  previewTessMindContext,
  rollbackTessRsiProposal,
  saveTessRuntimeMemory,
  setTessRsiKillSwitch,
  startTessRsiCycle,
  updateTessPersonalMemory,
} from "@t3tools/client-runtime/tess-runtime";
import {
  AuthOrchestrationOperateScope,
  type TessDreamJournal,
  type TessMindContextPreview,
  type TessRsiProposal,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg, T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

type Tab = "memory" | "profile" | "dreams" | "improve" | "context";
type Prepared = PreparedConnection;

/** Loads one server resource and runs actions that reload it; failures become toasts. */
function useServerResource<A>(prepared: Prepared, load: (prepared: Prepared) => Promise<A>) {
  const [data, setData] = useState<A | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useStableCallback(async (connection: Prepared) => {
    const next = await load(connection).catch((error: unknown) => {
      notifyFailure(error);
      return null;
    });
    if (next !== null) setData(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Tess state from the server when the connection changes
  useEffect(() => {
    void reload(prepared);
  }, [prepared, reload]);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    const ok = await work().then(
      () => true,
      (error: unknown) => (notifyFailure(error), false),
    );
    setBusy(false);
    await reload(prepared);
    return ok;
  };
  return { data, busy, act, reload: () => reload(prepared) };
}

function notifyFailure(error: unknown) {
  toastManager.add({
    type: "error",
    title: m(msg("Tess could not do that.")),
    description:
      error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error),
  });
}

const day = (ms: number) => new Date(ms).toLocaleDateString();

export function TessMindSettingsPanel() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [tab, setTab] = useState<Tab>("memory");
  return (
    <SettingsPageContainer>
      <ToggleGroup
        aria-label={gt("Tess section")}
        variant="segmented"
        value={[tab]}
        onValueChange={(next) => {
          if (next[0]) setTab(next[0] as Tab);
        }}
      >
        <Toggle value="memory">{gt("Memory")}</Toggle>
        <Toggle value="profile">{gt("Profile")}</Toggle>
        <Toggle value="dreams">{gt("Dreams")}</Toggle>
        <Toggle value="improve">{gt("Self-improvement")}</Toggle>
        <Toggle value="context">{gt("Context")}</Toggle>
      </ToggleGroup>
      {prepared === null ? (
        <T>
          <p className="text-muted-foreground text-sm">
            Connect to your T3 Code server to see what Tess knows.
          </p>
        </T>
      ) : !canOperate ? (
        <T>
          <p className="text-muted-foreground text-sm">
            Tess's memory needs operate access to this server.
          </p>
        </T>
      ) : tab === "memory" ? (
        <MemoryTab prepared={prepared} />
      ) : tab === "profile" ? (
        <ProfileTab prepared={prepared} />
      ) : tab === "dreams" ? (
        <DreamsTab prepared={prepared} />
      ) : tab === "improve" ? (
        <ImproveTab prepared={prepared} />
      ) : (
        <ContextTab prepared={prepared} />
      )}
    </SettingsPageContainer>
  );
}

function MemoryTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [forgetToken, setForgetToken] = useState<{ id: string; token: string } | null>(null);
  const memories = useServerResource(prepared, (p) =>
    listTessRuntimeMemories(p, { ...(query.trim() ? { query: query.trim() } : {}), limit: 100 }),
  );
  const forget = (id: string) =>
    memories.act(async () => {
      if (forgetToken?.id === id) {
        await forgetTessRuntimeMemory(prepared, {
          selector: { type: "id", id },
          phase: { phase: "confirm", token: forgetToken.token },
        });
        setForgetToken(null);
        return;
      }
      const preview = await forgetTessRuntimeMemory(prepared, {
        selector: { type: "id", id },
        phase: { phase: "preview" },
      });
      if (preview.phase === "preview") setForgetToken({ id, token: preview.token });
    });
  return (
    <SettingsSection title={gt("What Tess remembers")}>
      <SettingsRow
        title={gt("Search")}
        control={
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void memories.reload();
            }}
          >
            <Input
              aria-label={gt("Search memories")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button type="submit" variant="outline" size="sm">
              {gt("Search")}
            </Button>
          </form>
        }
      />
      {memories.data?.memories.length === 0 ? (
        <SettingsRow title={gt("Nothing remembered yet.")} />
      ) : null}
      {memories.data?.memories.map((memory) => (
        <SettingsRow
          key={memory.id}
          title={
            editing?.id === memory.id ? (
              <Textarea
                aria-label={gt("Memory text")}
                value={editing.text}
                onChange={(event) => setEditing({ id: memory.id, text: event.target.value })}
              />
            ) : (
              memory.text
            )
          }
          description={`${memory.layer} · ${memory.subject} · ${memory.provenance} · ${day(memory.created)}`}
          control={
            <div className="flex flex-wrap gap-1">
              {editing?.id === memory.id ? (
                <>
                  <Button
                    size="sm"
                    disabled={memories.busy || !editing.text.trim()}
                    onClick={() =>
                      void memories
                        .act(() =>
                          editTessRuntimeMemory(prepared, {
                            id: memory.id,
                            text: editing.text.trim(),
                          }),
                        )
                        .then(() => setEditing(null))
                    }
                  >
                    {gt("Save")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    {gt("Cancel")}
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setEditing({ id: memory.id, text: memory.text })}
                >
                  {gt("Edit")}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                disabled={memories.busy}
                onClick={() =>
                  void memories.act(() =>
                    pinTessRuntimeMemory(prepared, { id: memory.id, pinned: !memory.pinned }),
                  )
                }
              >
                {memory.pinned ? gt("Unpin") : gt("Pin")}
              </Button>
              <Button
                size="sm"
                variant={forgetToken?.id === memory.id ? "destructive" : "ghost-destructive"}
                disabled={memories.busy}
                onClick={() => void forget(memory.id)}
              >
                {forgetToken?.id === memory.id ? gt("Confirm forget") : gt("Forget")}
              </Button>
            </div>
          }
        />
      ))}
    </SettingsSection>
  );
}

function ProfileTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const [phrase, setPhrase] = useState("");
  const [aliasPhrase, setAliasPhrase] = useState("");
  const [aliasTarget, setAliasTarget] = useState("");
  const personal = useServerResource(prepared, getTessPersonalMemory);
  const traits = useServerResource(prepared, (p) => listTessMindTraits(p));
  const graph = useServerResource(prepared, (p) => getTessMindGraph(p, {}));
  const state = personal.data;
  const entityName = new Map(graph.data?.entities.map((e) => [e.id, e.name]));
  const addAlias = async (said: string, target: string) => {
    const found = await getTessMindGraph(prepared, { entity: target });
    const entity =
      found.entities.find((e) => e.name.toLowerCase() === target.toLowerCase()) ??
      (found.entities.length === 1 ? found.entities[0] : undefined);
    // Like never-say rules, an alias must be backed by his own words, so they are saved first.
    const source = await saveTessRuntimeMemory(prepared, {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- stored as his words, not shown as UI copy
      text: `When I say "${said}" I mean ${entity?.name ?? target}`,
      provenance: "settings",
    });
    // A name Tess has not met yet becomes an entity, with this alias, when she next dreams.
    if (!entity) {
      toastManager.add({
        type: "success",
        title: gt("Saved"),
        description: gt("Tess will link “{said}” to {name} the next time she dreams.", {
          said,
          name: target,
        }),
      });
      return;
    }
    await updateTessPersonalMemory(prepared, {
      type: "alias_add",
      phrase: said,
      entityId: entity.id,
      scope: "tess/owner",
      subject: "owner",
      sourceId: source.id,
    });
  };
  return (
    <>
      <SettingsSection title={gt("Profile card")}>
        <SettingsRow
          title={state?.card.text || gt("No profile card yet.")}
          description={state ? gt("{bytes} bytes", { bytes: state.card.bytes }) : undefined}
        />
      </SettingsSection>
      <SettingsSection title={gt("What Tess infers about you")}>
        {traits.data?.traits.length === 0 ? <SettingsRow title={gt("No inferences yet.")} /> : null}
        {traits.data?.traits.map((trait) => (
          <SettingsRow
            key={trait.id}
            title={trait.statement}
            description={gt("{facet} · {status} · confidence {confidence}", {
              facet: trait.facet,
              status: trait.status,
              confidence: trait.confidence.toFixed(2),
            })}
            control={
              <div className="flex gap-1">
                {trait.status === "inferred" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={traits.busy}
                    onClick={() =>
                      void traits.act(() =>
                        decideTessMindTrait(prepared, {
                          id: trait.id,
                          decision: "confirm",
                          expectedRevision: trait.revision,
                        }),
                      )
                    }
                  >
                    {gt("That's right")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={traits.busy}
                  onClick={() =>
                    void traits.act(() =>
                      decideTessMindTrait(prepared, {
                        id: trait.id,
                        decision: "reject",
                        expectedRevision: trait.revision,
                      }),
                    )
                  }
                >
                  {gt("Wrong")}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      <SettingsSection title={gt("Aliases")}>
        {state?.aliases.length === 0 ? <SettingsRow title={gt("No aliases yet.")} /> : null}
        {state?.aliases.map((alias) => (
          <SettingsRow
            key={alias.id}
            title={`${alias.phrase} → ${entityName.get(alias.entityId) ?? alias.entityId}`}
            description={alias.scope}
            control={
              <Button
                size="sm"
                variant="ghost-destructive"
                disabled={personal.busy}
                onClick={() =>
                  void personal.act(() =>
                    updateTessPersonalMemory(prepared, { type: "alias_remove", id: alias.id }),
                  )
                }
              >
                {gt("Remove")}
              </Button>
            }
          />
        ))}
        <SettingsRow
          title={gt("Add an alias")}
          description={gt("A phrase you use, and who or what Tess should take it to mean.")}
          control={
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const said = aliasPhrase.trim();
                const target = aliasTarget.trim();
                if (!said || !target) return;
                void personal
                  .act(() => addAlias(said, target))
                  .then((ok) => {
                    if (!ok) return;
                    setAliasPhrase("");
                    setAliasTarget("");
                  });
              }}
            >
              <Input
                aria-label={gt("When I say")}
                placeholder={gt("When I say")}
                value={aliasPhrase}
                onChange={(event) => setAliasPhrase(event.target.value)}
              />
              <Input
                aria-label={gt("I mean")}
                placeholder={gt("I mean")}
                value={aliasTarget}
                onChange={(event) => setAliasTarget(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={personal.busy}>
                {gt("Add")}
              </Button>
            </form>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt("Never say")}>
        {state?.neverSay.map((rule) => (
          <SettingsRow
            key={rule.id}
            title={rule.phrase}
            control={
              <Button
                size="sm"
                variant="ghost-destructive"
                disabled={personal.busy}
                onClick={() =>
                  void personal.act(() =>
                    updateTessPersonalMemory(prepared, { type: "never_say_remove", id: rule.id }),
                  )
                }
              >
                {gt("Remove")}
              </Button>
            }
          />
        ))}
        <SettingsRow
          title={gt("Add a phrase Tess must never say")}
          control={
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const text = phrase.trim();
                if (!text) return;
                // The store only accepts a rule backed by his own words, so they are saved first.
                void personal
                  .act(async () => {
                    const source = await saveTessRuntimeMemory(prepared, {
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- stored as his words; the store matches this English phrasing
                      text: `Never say "${text}"`,
                      provenance: "settings",
                    });
                    await updateTessPersonalMemory(prepared, {
                      type: "never_say_add",
                      phrase: text,
                      sourceId: source.id,
                    });
                  })
                  .then(() => setPhrase(""));
              }}
            >
              <Input
                aria-label={gt("Phrase")}
                value={phrase}
                onChange={(event) => setPhrase(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={personal.busy}>
                {gt("Add")}
              </Button>
            </form>
          }
        />
      </SettingsSection>
    </>
  );
}

function DreamsTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const [open, setOpen] = useState<TessDreamJournal | null>(null);
  const dreams = useServerResource(prepared, listTessDreams);
  const reviews = useServerResource(prepared, (p) => listTessMindReviews(p));
  const openDream = async (id: string) => setOpen((await getTessDream(prepared, id)).dream);
  const actOnOpen = (work: () => Promise<unknown>) =>
    dreams.act(async () => {
      await work();
      if (open) await openDream(open.id);
    });
  return (
    <>
      <SettingsSection
        title={gt("Dream journal")}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={dreams.busy}
            onClick={() =>
              void dreams.act(() => actOnTessDream(prepared, { type: "run", force: true }))
            }
          >
            {gt("Dream now")}
          </Button>
        }
      >
        {dreams.data?.dreams.length === 0 ? <SettingsRow title={gt("No dreams yet.")} /> : null}
        {dreams.data?.dreams.map((dream) => (
          <SettingsRow
            key={dream.id}
            title={`${day(dream.created)} · ${dream.model}`}
            description={dream.status}
            control={
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void openDream(dream.id).catch(notifyFailure)}
                >
                  {gt("Open")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={dreams.busy}
                  onClick={() =>
                    void actOnOpen(() =>
                      actOnTessDream(prepared, { type: "rollback", dreamId: dream.id }),
                    )
                  }
                >
                  {gt("Roll back")}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      {open ? (
        <SettingsSection title={gt("Changes from {date}", { date: day(open.created) })}>
          {open.changes.map((change) => (
            <SettingsRow
              key={change.id}
              title={change.text}
              description={`${change.operation} · ${change.status} · ${change.reason}`}
              control={
                change.status === "pending" ? (
                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={dreams.busy}
                      onClick={() =>
                        void actOnOpen(() =>
                          actOnTessDream(prepared, { type: "accept", changeId: change.id }),
                        )
                      }
                    >
                      {gt("Accept")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost-destructive"
                      disabled={dreams.busy}
                      onClick={() =>
                        void actOnOpen(() =>
                          actOnTessDream(prepared, { type: "reject", changeId: change.id }),
                        )
                      }
                    >
                      {gt("Reject")}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt("Review journal")}>
        {reviews.data?.entries.length === 0 ? (
          <SettingsRow title={gt("Nothing to review.")} />
        ) : null}
        {reviews.data?.entries.map((entry) => {
          const decide = (decision: "accept" | "reject" | "rollback") =>
            void reviews.act(() =>
              decideTessMindReview(prepared, {
                id: entry.id,
                decision,
                expectedRevision: entry.revision,
              }),
            );
          return (
            <SettingsRow
              key={entry.id}
              title={entry.summary}
              description={`${entry.system} · ${entry.status} · ${entry.actor} · ${day(entry.created)}`}
              control={
                <div className="flex gap-1">
                  {entry.status === "pending" ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={reviews.busy}
                        onClick={() => decide("accept")}
                      >
                        {gt("Accept")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        disabled={reviews.busy}
                        onClick={() => decide("reject")}
                      >
                        {gt("Reject")}
                      </Button>
                    </>
                  ) : entry.status === "applied" || entry.status === "accepted" ? (
                    <Button
                      size="sm"
                      variant="ghost-destructive"
                      disabled={reviews.busy}
                      onClick={() => decide("rollback")}
                    >
                      {gt("Roll back")}
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })}
      </SettingsSection>
    </>
  );
}

/** The knobs a mind-policy proposal changes, as "path before → after". */
function knobChanges(artifact: TessRsiProposal["artifact"]): string | null {
  if (artifact.kind !== "mind-policy") return null;
  const flat = (value: unknown, path = "", out = new Map<string, string>()) => {
    if (value !== null && typeof value === "object")
      for (const [k, v] of Object.entries(value)) flat(v, path ? `${path}.${k}` : k, out);
    else out.set(path, String(value));
    return out;
  };
  const parse = (text: string) => {
    try {
      return flat(JSON.parse(text));
    } catch {
      return new Map<string, string>();
    }
  };
  const before = parse(artifact.before);
  const after = parse(artifact.after);
  const changed = [...after].filter(([k, v]) => before.get(k) !== v);
  return changed
    .map(
      ([k, v]) => `${k.replace(/^(contextPolicy|retrieval)\./, "")} ${before.get(k) ?? "?"} → ${v}`,
    )
    .join(", ");
}

function ImproveTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const page = useServerResource(prepared, getTessRsiApprovalPage);
  const weekly = useServerResource(prepared, getTessMindWeekly);
  const rsi = page.data;
  const week = weekly.data;
  return (
    <>
      <SettingsSection title={gt("Self-improvement")}>
        <SettingsRow
          title={gt("Kill switch")}
          description={gt("Stops every improvement cycle until you turn it off.")}
          control={
            <Switch
              aria-label={gt("Kill switch")}
              checked={rsi?.killSwitchEngaged ?? false}
              disabled={rsi === null || page.busy}
              onCheckedChange={(engaged) =>
                void page.act(() => setTessRsiKillSwitch(prepared, { engaged }))
              }
            />
          }
        />
        <SettingsRow
          title={gt("Tune memory recall now")}
          description={gt(
            "Tries small changes to how Tess picks memories, scored on your own past turns. It only proposes; nothing changes until you approve. Also runs on its own once a day while you're away.",
          )}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={rsi === null || rsi.killSwitchEngaged || page.busy}
              onClick={() =>
                void page.act(async () => {
                  const run = await startTessRsiCycle(prepared, { layer: "tess-memory" });
                  toastManager.add({
                    type: "info",
                    title: gt("Tuning finished"),
                    description:
                      run.cycle.variantsGenerated === 0
                        ? gt(
                            "Not enough of your own turns to tune on yet. Talk with Tess a while and try again.",
                          )
                        : run.proposals.length === 0
                          ? gt(
                              "Tried {count} changes; none beat the current setup on your held-back turns.",
                              {
                                count: run.cycle.variantsGenerated,
                              },
                            )
                          : gt("Found a better setup. Review it below."),
                  });
                })
              }
            >
              {gt("Tune now")}
            </Button>
          }
        />
        {rsi?.pendingProposals.length === 0 ? (
          <SettingsRow title={gt("No proposals waiting for you.")} />
        ) : null}
        {rsi?.pendingProposals.map((proposal) => (
          <SettingsRow
            key={proposal.id}
            title={proposal.title}
            description={[proposal.summary, knobChanges(proposal.artifact)]
              .filter(Boolean)
              .join(" ")}
            control={
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page.busy}
                  onClick={() =>
                    void page.act(() =>
                      decideTessRsiProposal(prepared, { proposalId: proposal.id, approved: true }),
                    )
                  }
                >
                  {gt("Approve")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={page.busy}
                  onClick={() =>
                    void page.act(() =>
                      decideTessRsiProposal(prepared, { proposalId: proposal.id, approved: false }),
                    )
                  }
                >
                  {gt("Reject")}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      <SettingsSection title={gt("Recent changes")}>
        {rsi?.recentProposals.map((proposal) => (
          <SettingsRow
            key={proposal.id}
            title={proposal.title}
            description={[proposal.status, knobChanges(proposal.artifact)]
              .filter(Boolean)
              .join(": ")}
            control={
              proposal.status === "applied" || proposal.status === "approved" ? (
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={page.busy}
                  onClick={() =>
                    void page.act(() =>
                      rollbackTessRsiProposal(prepared, { proposalId: proposal.id }),
                    )
                  }
                >
                  {gt("Roll back")}
                </Button>
              ) : undefined
            }
          />
        ))}
      </SettingsSection>
      {week ? (
        <SettingsSection title={gt("This week")}>
          <SettingsRow
            title={gt("Corrections from you")}
            control={<Badge variant="outline">{week.corrections}</Badge>}
          />
          <SettingsRow
            title={gt("Tasks completed")}
            control={<Badge variant="outline">{week.tasksCompleted}</Badge>}
          />
          <SettingsRow
            title={gt("Model calls")}
            description={gt("{input} tokens in, {output} out", {
              input: week.modelCalls.inputTokens,
              output: week.modelCalls.outputTokens,
            })}
            control={<Badge variant="outline">{week.modelCalls.calls}</Badge>}
          />
          <SettingsRow
            title={gt("Audit log intact")}
            control={
              <Badge variant={week.ledgerOk ? "success" : "error"}>
                {week.ledgerOk ? gt("Yes") : gt("No")}
              </Badge>
            }
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

const POLICY_PRE =
  "max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/40 p-2 text-xs";

function prettyJson(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function ContextTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const [input, setInput] = useState("");
  const [mode, setMode] = useState<"voice" | "chat">("voice");
  const [preview, setPreview] = useState<TessMindContextPreview | null>(null);
  const settings = useServerResource(prepared, getTessMindSettings);
  const run = () =>
    void previewTessMindContext(prepared, { input, mode }).then(setPreview).catch(notifyFailure);
  return (
    <>
      <SettingsSection title={gt("What Tess would see")}>
        <SettingsRow
          title={gt("A message to Tess")}
          control={
            <ToggleGroup
              aria-label={gt("Context mode")}
              variant="segmented"
              value={[mode]}
              onValueChange={(next) => {
                if (next[0] === "voice" || next[0] === "chat") setMode(next[0]);
              }}
            >
              <Toggle value="voice">{gt("Voice")}</Toggle>
              <Toggle value="chat">{gt("Chat")}</Toggle>
            </ToggleGroup>
          }
        >
          <div className="flex flex-col gap-2 pt-2 pb-2">
            <Textarea
              aria-label={gt("A message to Tess")}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            />
            <Button
              className="self-end"
              size="sm"
              variant="outline"
              disabled={!input.trim()}
              onClick={run}
            >
              {gt("Preview")}
            </Button>
          </div>
        </SettingsRow>
        {preview ? (
          <>
            <SettingsRow
              title={gt("Context")}
              description={gt("{bytes} bytes in {ms} ms", {
                bytes: preview.bytes,
                ms: Math.round(preview.ms),
              })}
            >
              <pre className={POLICY_PRE}>{preview.text}</pre>
            </SettingsRow>
            {preview.decisions.map((decision) => (
              <SettingsRow
                key={`${decision.slot}:${decision.id}`}
                title={`${decision.slot} · ${decision.id}`}
                description={decision.reason}
                control={
                  <Badge variant={decision.included ? "success" : "outline"}>
                    {decision.included ? gt("Included") : gt("Left out")}
                  </Badge>
                }
              />
            ))}
          </>
        ) : null}
      </SettingsSection>
      <SettingsSection title={gt("Context policy")}>
        <SettingsRow
          title={gt("Current policy")}
          description={
            <T>
              Changes go through the review journal; revision{" "}
              <Var>{settings.data?.revision ?? 0}</Var>.
            </T>
          }
        >
          <pre className={POLICY_PRE}>{prettyJson(settings.data?.contextPolicy ?? "")}</pre>
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
