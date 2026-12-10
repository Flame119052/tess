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
  getTessHome,
  getTessMindGraph,
  getTessMindLocalModels,
  getTessMindRoles,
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
  restoreTessTidy,
  rollbackTessRsiProposal,
  saveTessRuntimeMemory,
  setTessMindRoles,
  setTessRsiKillSwitch,
  startTessRsiCycle,
  tidyTessHome,
  updateTessPersonalMemory,
} from "@t3tools/client-runtime/tess-runtime";
import {
  AuthOrchestrationOperateScope,
  type TessDreamJournal,
  type TessMemoryItem,
  type TessMindContextPreview,
  type TessMindReviewEntry,
  type TessMindRole,
  type TessMindRoleConfig,
  type TessMindTrait,
  type TessRsiProposal,
  type TessRsiProposalStatus,
  type TessTidyAction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { msg, T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { formatBytes } from "../../lib/formatBytes";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { baseName, formatWhen, friendlyModelName, humanizeKey } from "./tessFriendly";

type Tab = "memory" | "profile" | "dreams" | "improve" | "models" | "advanced";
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

export function TessMindSettingsPanel() {
  return (
    <SettingsPageContainer>
      <TessMindSettingsBody />
    </SettingsPageContainer>
  );
}

/** The tabbed mind UI without its own page container, so the Tess settings page can nest it. */
export function TessMindSettingsBody({
  area = "all",
}: {
  readonly area?: "all" | "tess" | "privacy";
}) {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [selectedTab, setTab] = useState<Tab>(area === "tess" ? "profile" : "memory");
  const simple = useClientSettings((settings) => settings.interfaceMode) === "simple";
  const tab = selectedTab === "advanced" && simple ? "profile" : selectedTab;
  const intro: Record<Tab, string> = {
    memory: gt`Things Tess has remembered. Edit, pin or forget anything.`,
    profile: gt`What Tess has learned about you, and how she should talk to you.`,
    dreams: gt`While you're away, Tess looks back over recent conversations and suggests what to remember.`,
    improve: gt`Small changes Tess tries so she gets better for you. Nothing changes without your approval.`,
    models: gt`Choose which models run Tess's background jobs.`,
    advanced: gt`Tess's own workspace and what she sees when she answers.`,
  };
  return (
    <>
      <div className="space-y-2">
        <ToggleGroup
          aria-label={gt`Tess section`}
          variant="segmented"
          value={[tab]}
          onValueChange={(next) => {
            if (next[0]) setTab(next[0] as Tab);
          }}
        >
          {area !== "tess" ? <Toggle value="memory">{gt`Memory`}</Toggle> : null}
          {area !== "privacy" ? <Toggle value="profile">{gt`About you`}</Toggle> : null}
          {area !== "privacy" ? <Toggle value="dreams">{gt`Dreams`}</Toggle> : null}
          {area !== "privacy" ? <Toggle value="improve">{gt`Improvements`}</Toggle> : null}
          {area !== "privacy" ? <Toggle value="models">{gt`Models`}</Toggle> : null}
          {area !== "privacy" && !simple ? <Toggle value="advanced">{gt`Advanced`}</Toggle> : null}
        </ToggleGroup>
        <p className="px-1 text-sm text-muted-foreground">{intro[tab]}</p>
      </div>
      {prepared === null ? (
        <T>
          <p className="text-muted-foreground text-sm">
            Connect to your server to see what Tess remembers.
          </p>
        </T>
      ) : !canOperate ? (
        <T>
          <p className="text-muted-foreground text-sm">
            You don't have permission to change Tess's memory on this server.
          </p>
        </T>
      ) : tab === "memory" ? (
        <MemoryTab prepared={prepared} />
      ) : tab === "profile" ? (
        <ProfileTab prepared={prepared} />
      ) : tab === "dreams" ? (
        <DreamsTab prepared={prepared} />
      ) : tab === "models" ? (
        <ModelsTab prepared={prepared} />
      ) : tab === "improve" ? (
        <ImproveTab prepared={prepared} />
      ) : (
        <>
          <HomeTab prepared={prepared} />
          <ContextTab prepared={prepared} />
        </>
      )}
    </>
  );
}

function ModelsTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const roles = useServerResource(prepared, getTessMindRoles);
  const localModels = useServerResource(prepared, getTessMindLocalModels);
  const providers = useEnvironmentProviders().get(prepared.environmentId) ?? [];
  const settings = useEnvironmentSettings(prepared.environmentId);
  const instanceEntries = providerInstanceEntriesFor(providers, settings, null);
  const endpoints = localModels.data?.endpoints ?? [];
  const titles: Record<TessMindRole, string> = {
    dream: gt`Dreaming`,
    scout: gt`Finding improvements`,
    researcher: gt`Researching improvements`,
    reviewer: gt`Reviewing improvements`,
    judge: gt`Scoring answers`,
  };
  const modeLabels = {
    cloud: gt`Cloud`,
    local: gt`On this computer`,
    off: gt`Off`,
  } as const;
  const serverLabels = new Map<string, string>();
  const serverLabel = (baseUrl: string) => {
    const known = serverLabels.get(baseUrl);
    if (known !== undefined) return known;
    const host = (() => {
      try {
        return new URL(baseUrl);
      } catch {
        return null;
      }
    })();
    const here = host !== null && ["localhost", "127.0.0.1", "[::1]"].includes(host.hostname);
    const base = here ? gt`This computer` : (host?.hostname ?? baseUrl);
    const sameBase = [
      ...new Set([...endpoints.map((entry) => entry.baseUrl), ...roleServers]),
    ].filter((other) => {
      try {
        const next = new URL(other);
        const nextHere = ["localhost", "127.0.0.1", "[::1]"].includes(next.hostname);
        return (nextHere ? gt`This computer` : next.hostname) === base;
      } catch {
        return false;
      }
    });
    const label = sameBase.length > 1 && host !== null ? `${base} (${host.host})` : base;
    serverLabels.set(baseUrl, label);
    return label;
  };

  const roleServers = (roles.data?.roles ?? []).map((role) => role.localBaseUrl);

  const saveRole = (role: TessMindRoleConfig, patch: Partial<TessMindRoleConfig>) => {
    const current = roles.data;
    if (!current) return;
    void roles.act(() =>
      setTessMindRoles(prepared, {
        roles: current.roles.map((candidate) =>
          candidate.role === role.role ? { ...candidate, ...patch } : candidate,
        ),
        expectedRevision: current.revision,
      }),
    );
  };

  const chooseCloud = (role: TessMindRoleConfig) => {
    const requested = instanceEntries.find(
      (entry) => String(entry.instanceId) === role.providerInstanceId,
    );
    const entry = requested ?? instanceEntries[0];
    const model =
      role.model && entry?.models.some((candidate) => candidate.slug === role.model)
        ? role.model
        : (entry?.models.find((candidate) => candidate.isDefault)?.slug ?? entry?.models[0]?.slug);
    saveRole(role, {
      backend: "subscription",
      ...(entry ? { providerInstanceId: String(entry.instanceId) } : {}),
      ...(model ? { model } : {}),
    });
  };

  const chooseLocal = (role: TessMindRoleConfig) => {
    const endpoint = endpoints.find((candidate) => candidate.baseUrl === role.localBaseUrl);
    saveRole(role, {
      backend: "local",
      localModel: role.localModel || endpoint?.models[0] || "",
    });
  };

  return (
    <SettingsSection
      title={gt`Models for background jobs`}
      description={gt`Run each job in the cloud with one of your accounts, or on this computer. A job set to run on this computer waits instead of switching to the cloud. These choices follow Tess between machines.`}
    >
      {(roles.data?.roles ?? []).map((role) => {
        const mode: keyof typeof modeLabels =
          role.backend === "local" ? "local" : role.backend === "off" ? "off" : "cloud";
        const endpoint = endpoints.find((candidate) => candidate.baseUrl === role.localBaseUrl);
        const localModelMissing =
          mode === "local" &&
          endpoint?.reachable === true &&
          role.localModel.length > 0 &&
          !endpoint.models.includes(role.localModel);
        const description =
          mode === "off"
            ? gt`Paused.`
            : mode === "local"
              ? endpoint?.reachable !== true
                ? gt`Not installed on this machine yet.`
                : localModelMissing
                  ? gt`Waiting: the chosen local model isn't installed.`
                  : gt`Runs on this computer.`
              : role.backend === "brain"
                ? gt`Uses Tess's main model. Pick a cloud model to give this job its own.`
                : gt`Runs in the cloud.`;
        const activeEntry =
          instanceEntries.find((entry) => String(entry.instanceId) === role.providerInstanceId) ??
          instanceEntries[0];
        const activeModel =
          role.model ??
          activeEntry?.models.find((candidate) => candidate.isDefault)?.slug ??
          activeEntry?.models[0]?.slug ??
          "";
        return (
          <SettingsRow
            key={role.role}
            title={titles[role.role]}
            description={description}
            control={
              <div className="flex flex-col items-end gap-2">
                <Select
                  value={mode}
                  disabled={roles.busy}
                  onValueChange={(value) => {
                    if (value === "cloud") chooseCloud(role);
                    else if (value === "local") chooseLocal(role);
                    else if (value === "off") saveRole(role, { backend: "off" });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Where this job runs`}>
                    <SelectValue>{modeLabels[mode]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    <SelectItem value="cloud" disabled={instanceEntries.length === 0}>
                      <T>Cloud</T>
                    </SelectItem>
                    <SelectItem value="local">
                      {endpoints.some((candidate) => candidate.reachable) ? (
                        <T>On this computer</T>
                      ) : (
                        <T>On this computer (not installed yet)</T>
                      )}
                    </SelectItem>
                    <SelectItem value="off">
                      <T>Off</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
                {mode === "cloud" ? (
                  activeEntry ? (
                    <ProviderModelPicker
                      environmentId={prepared.environmentId}
                      activeInstanceId={activeEntry.instanceId}
                      model={activeModel}
                      lockedProvider={null}
                      instanceEntries={instanceEntries}
                      modelOptionsByInstance={getCustomModelOptionsByInstance(
                        settings,
                        providers,
                        activeEntry.instanceId,
                        activeModel,
                      )}
                      isComposerOwned={false}
                      size="sm"
                      compact
                      popupAlign="end"
                      triggerAriaLabel={gt`Cloud model for this job`}
                      disabled={roles.busy}
                      onInstanceModelChange={(instanceId, model) =>
                        saveRole(role, {
                          backend: "subscription",
                          providerInstanceId: String(instanceId),
                          model,
                        })
                      }
                    />
                  ) : (
                    <T>
                      <span className="text-muted-foreground text-xs">
                        You have no cloud accounts connected on this server.
                      </span>
                    </T>
                  )
                ) : null}
                {mode === "local" ? (
                  <div className="flex flex-wrap justify-end gap-2">
                    <Select
                      value={role.localBaseUrl}
                      disabled={roles.busy || endpoints.length === 0}
                      onValueChange={(value) => {
                        if (typeof value === "string") saveRole(role, { localBaseUrl: value });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Where the local model runs`}>
                        <SelectValue>{serverLabel(role.localBaseUrl)}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {[
                          ...new Set([
                            role.localBaseUrl,
                            ...endpoints.map((entry) => entry.baseUrl),
                          ]),
                        ].map((baseUrl) => (
                          <SelectItem key={baseUrl} value={baseUrl}>
                            {serverLabel(baseUrl)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Select
                      value={role.localModel}
                      disabled={roles.busy || !endpoint || endpoint.models.length === 0}
                      onValueChange={(value) => {
                        if (typeof value === "string") saveRole(role, { localModel: value });
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Local model`}>
                        <SelectValue>
                          {role.localModel
                            ? friendlyModelName(role.localModel)
                            : gt`Choose a local model`}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {role.localModel &&
                        !(endpoint?.models.includes(role.localModel) ?? false) ? (
                          <SelectItem value={role.localModel}>
                            {friendlyModelName(role.localModel)}
                          </SelectItem>
                        ) : null}
                        {(endpoint?.models ?? []).map((model) => (
                          <SelectItem key={model} value={model}>
                            {friendlyModelName(model)}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}
              </div>
            }
          />
        );
      })}
    </SettingsSection>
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
  const layerLabels: Record<TessMemoryItem["layer"], string> = {
    episodic: gt`Something that happened`,
    semantic: gt`A fact`,
    procedural: gt`How you like things done`,
    profile: gt`About you`,
  };
  return (
    <SettingsSection title={gt`What Tess remembers`}>
      <SettingsRow
        title={gt`Search`}
        control={
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void memories.reload();
            }}
          >
            <Input
              aria-label={gt`Search memories`}
              placeholder={gt`Search memories`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button type="submit" variant="outline" size="sm">
              {gt`Search`}
            </Button>
          </form>
        }
      />
      {memories.data?.memories.length === 0 ? (
        <SettingsRow
          title={query.trim() ? gt`No memories match that search.` : gt`Nothing remembered yet.`}
          description={
            query.trim() ? undefined : gt`As you talk with Tess, useful things will show up here.`
          }
        />
      ) : null}
      {memories.data?.memories.map((memory) => (
        <SettingsRow
          key={memory.id}
          title={
            editing?.id === memory.id ? (
              <Textarea
                aria-label={gt`Memory text`}
                value={editing.text}
                onChange={(event) => setEditing({ id: memory.id, text: event.target.value })}
              />
            ) : (
              memory.text
            )
          }
          description={[
            layerLabels[memory.layer],
            memory.subject.startsWith("guest:") ? gt`About someone else` : null,
            formatWhen(memory.created),
          ]
            .filter(Boolean)
            .join(" · ")}
          status={memory.pinned ? <Badge variant="outline">{gt`Pinned`}</Badge> : undefined}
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
                    {gt`Save`}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    {gt`Cancel`}
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setEditing({ id: memory.id, text: memory.text })}
                >
                  {gt`Edit`}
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
                {memory.pinned ? gt`Unpin` : gt`Pin`}
              </Button>
              <Button
                size="sm"
                variant={forgetToken?.id === memory.id ? "destructive" : "ghost-destructive"}
                disabled={memories.busy}
                onClick={() => void forget(memory.id)}
              >
                {forgetToken?.id === memory.id ? gt`Forget for good` : gt`Forget`}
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
  const facetLabels: Record<TessMindTrait["facet"], string> = {
    preference: gt`Preference`,
    answer_style: gt`How you like answers`,
    rhythm: gt`Routine`,
    vocabulary: gt`Words you use`,
    annoyance: gt`Pet peeve`,
    constraint: gt`Rule`,
    relationship: gt`People`,
  };
  const traitStatusLabels: Record<TessMindTrait["status"], string> = {
    inferred: gt`Not confirmed`,
    confirmed: gt`Confirmed`,
    rejected: gt`Marked wrong`,
    superseded: gt`Replaced`,
  };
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
        title: gt`Saved`,
        description: gt`Tess will link “${{ said }}” to ${{ name: target }} the next time she dreams.`,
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
      <SettingsSection title={gt`Your profile`}>
        <SettingsRow title={state?.card.text || gt`Tess hasn't written a profile of you yet.`} />
      </SettingsSection>
      <SettingsSection
        title={gt`What Tess has picked up`}
        description={gt`Tell Tess when she's right or wrong.`}
      >
        {traits.data?.traits.length === 0 ? (
          <SettingsRow title={gt`Nothing yet. Tess learns as you talk.`} />
        ) : null}
        {traits.data?.traits.map((trait) => (
          <SettingsRow
            key={trait.id}
            title={trait.statement}
            description={`${facetLabels[trait.facet]} · ${traitStatusLabels[trait.status]} · ${
              trait.confidence >= 0.8
                ? gt`Very sure`
                : trait.confidence >= 0.5
                  ? gt`Fairly sure`
                  : gt`Not very sure`
            }`}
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
                    {gt`That's right`}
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
                  {gt`Wrong`}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      <SettingsSection
        title={gt`Nicknames`}
        description={gt`Teach Tess what a word or phrase of yours means.`}
      >
        {state?.aliases.length === 0 ? <SettingsRow title={gt`No nicknames yet.`} /> : null}
        {state?.aliases.map((alias) => (
          <SettingsRow
            key={alias.id}
            title={`${alias.phrase} → ${entityName.get(alias.entityId) ?? gt`someone or something`}`}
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
                {gt`Remove`}
              </Button>
            }
          />
        ))}
        <SettingsRow
          title={gt`Add a nickname`}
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
                aria-label={gt`When I say`}
                placeholder={gt`When I say`}
                value={aliasPhrase}
                onChange={(event) => setAliasPhrase(event.target.value)}
              />
              <Input
                aria-label={gt`I mean`}
                placeholder={gt`I mean`}
                value={aliasTarget}
                onChange={(event) => setAliasTarget(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={personal.busy}>
                {gt`Add`}
              </Button>
            </form>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Words Tess won't say`}>
        {state?.neverSay.length === 0 ? <SettingsRow title={gt`None yet.`} /> : null}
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
                {gt`Remove`}
              </Button>
            }
          />
        ))}
        <SettingsRow
          title={gt`Add a word or phrase`}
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
                aria-label={gt`Word or phrase`}
                placeholder={gt`Word or phrase`}
                value={phrase}
                onChange={(event) => setPhrase(event.target.value)}
              />
              <Button type="submit" size="sm" variant="outline" disabled={personal.busy}>
                {gt`Add`}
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
  const reviewSystemLabels: Record<TessMindReviewEntry["system"], string> = {
    dream: gt`Dream`,
    graph: gt`People and places`,
    skill: gt`Skills`,
    trait: gt`About you`,
    "context-policy": gt`What Tess sees`,
    retrieval: gt`Memory recall`,
    persona: gt`Personality`,
    proactivity: gt`Speaking up`,
    "scene-decision": gt`Awareness`,
    rsi: gt`Improvements`,
    scratch: gt`Working space`,
  };
  const reviewStatusLabels: Record<TessMindReviewEntry["status"], string> = {
    pending: gt`Waiting for you`,
    applied: gt`Applied`,
    accepted: gt`Accepted`,
    rejected: gt`Rejected`,
    rolled_back: gt`Undone`,
  };
  const dreamStatusLabels: Record<string, string> = {
    ready: gt`Waiting for you`,
    rolled_back: gt`Undone`,
  };
  const dreamOperationLabels: Record<string, string> = {
    upsert_memory: gt`Remember`,
    archive_memory: gt`Archive`,
  };
  const dreamChangeStatusLabels: Record<string, string> = {
    accepted: gt`Accepted`,
    rejected: gt`Rejected`,
    rolled_back: gt`Undone`,
  };
  return (
    <>
      <SettingsSection
        title={gt`Dreams`}
        description={gt`Each dream is a set of suggested changes to what Tess remembers. Review them, or undo a whole dream.`}
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={dreams.busy}
            onClick={() =>
              void dreams.act(() => actOnTessDream(prepared, { type: "run", force: true }))
            }
          >
            {gt`Dream now`}
          </Button>
        }
      >
        {dreams.data?.dreams.length === 0 ? (
          <SettingsRow
            title={gt`No dreams yet.`}
            description={gt`Tess dreams when you're away. You can also start one now.`}
          />
        ) : null}
        {dreams.data?.dreams.map((dream) => (
          <SettingsRow
            key={dream.id}
            title={formatWhen(dream.created)}
            description={[dreamStatusLabels[dream.status], friendlyModelName(dream.model)]
              .filter((part) => part !== undefined && part.length > 0)
              .join(" · ")}
            control={
              <div className="flex gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void openDream(dream.id).catch(notifyFailure)}
                >
                  {gt`Review`}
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
                  {gt`Undo`}
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      {open ? (
        <SettingsSection title={gt`Changes from ${{ date: formatWhen(open.created) }}`}>
          {open.changes.map((change) => (
            <SettingsRow
              key={change.id}
              title={change.text}
              description={
                dreamOperationLabels[change.operation]
                  ? `${dreamOperationLabels[change.operation]} · ${change.reason}`
                  : change.reason
              }
              status={
                dreamChangeStatusLabels[change.status] === undefined ? undefined : (
                  <Badge variant="outline">{dreamChangeStatusLabels[change.status]}</Badge>
                )
              }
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
                      {gt`Accept`}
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
                      {gt`Reject`}
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      <SettingsSection
        title={gt`Changes Tess has made`}
        description={gt`Accept, reject or undo changes Tess made to herself.`}
      >
        {reviews.data?.entries.length === 0 ? <SettingsRow title={gt`Nothing to review.`} /> : null}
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
              description={`${reviewSystemLabels[entry.system]} · ${reviewStatusLabels[entry.status]} · ${formatWhen(entry.created)}`}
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
                        {gt`Accept`}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-destructive"
                        disabled={reviews.busy}
                        onClick={() => decide("reject")}
                      >
                        {gt`Reject`}
                      </Button>
                    </>
                  ) : entry.status === "applied" || entry.status === "accepted" ? (
                    <Button
                      size="sm"
                      variant="ghost-destructive"
                      disabled={reviews.busy}
                      onClick={() => decide("rollback")}
                    >
                      {gt`Undo`}
                    </Button>
                  ) : null}
                </div>
              }
            />
          );
        })}
      </SettingsSection>
      <TidyLog prepared={prepared} />
    </>
  );
}

/** Every tidy step dreaming took in scratch, each one undoable. */
function TidyLog({
  prepared,
  onChanged,
}: {
  readonly prepared: Prepared;
  readonly onChanged?: () => unknown;
}) {
  const gt = useGT();
  const home = useServerResource(prepared, getTessHome);
  const act = (work: () => Promise<unknown>) => void home.act(work).then(() => onChanged?.());
  const log = home.data?.tidyLog ?? [];
  const tidyVerbs: Record<TessTidyAction["kind"], (name: string) => string> = {
    trash: (name) => gt`Moved ${{ name }} to the trash`,
    move: (name) => gt`Moved ${{ name }}`,
    merge: (name) => gt`Merged ${{ name }}`,
    archive: (name) => gt`Archived ${{ name }}`,
    purge: (name) => gt`Deleted ${{ name }} for good`,
    restore: (name) => gt`Restored ${{ name }}`,
  };
  return (
    <SettingsSection
      title={gt`Tidy-ups`}
      description={gt`Tess keeps her working space tidy. Every step can be undone.`}
      headerAction={
        <Button
          size="sm"
          variant="outline"
          disabled={home.busy}
          onClick={() => act(() => tidyTessHome(prepared))}
        >
          {gt`Tidy now`}
        </Button>
      }
    >
      {log.length === 0 ? <SettingsRow title={gt`Nothing tidied yet.`} /> : null}
      {log.map((action) => (
        <SettingsRow
          key={action.id}
          title={tidyVerbs[action.kind](baseName(action.from))}
          description={`${formatWhen(action.at)} · ${action.reason}`}
          control={
            action.kind === "restore" || action.kind === "purge" ? null : action.restored ? (
              <Badge variant="outline">{gt`Restored`}</Badge>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                disabled={home.busy}
                onClick={() => act(() => restoreTessTidy(prepared, { actionId: action.id }))}
              >
                {gt`Restore`}
              </Button>
            )
          }
        />
      ))}
    </SettingsSection>
  );
}

/** Tess's own workspace: accepted improvements as saved versions, and the private scratch area. */
function HomeTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const home = useServerResource(prepared, getTessHome);
  const data = home.data;
  return (
    <>
      <SettingsSection
        title={gt`Tess's workspace`}
        description={gt`Where Tess keeps the improvements you approve, plus a scratch area for one-off tasks.`}
      >
        <SettingsRow
          title={data?.created ? gt`Workspace` : gt`Not set up yet`}
          description={
            data?.created
              ? data.pendingProposals.length === 0
                ? gt`Nothing is waiting for your approval.`
                : gt`Improvements waiting for your approval: ${{ count: data.pendingProposals.length }}`
              : gt`Tess sets this up the first time she suggests an improvement or takes on a one-off task.`
          }
          control={
            <Badge variant={data?.created ? "success" : "outline"}>
              {data?.created ? gt`Ready` : gt`Not set up`}
            </Badge>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Approved improvements`}>
        {(data?.history.length ?? 0) === 0 ? (
          <SettingsRow title={gt`No improvements approved yet.`} />
        ) : null}
        {data?.history.map((commit) => (
          <SettingsRow
            key={commit.sha}
            title={commit.subject}
            description={formatWhen(commit.at)}
            control={
              commit.revertOf ? (
                <Badge variant="outline">{gt`Undone`}</Badge>
              ) : commit.proposalId ? (
                <Badge variant="success">{gt`Approved`}</Badge>
              ) : null
            }
          />
        ))}
      </SettingsSection>
      <SettingsSection
        title={gt`Scratch space`}
        description={gt`Tess uses this for one-off tasks that don't belong to a project.`}
      >
        {(data?.scratch.length ?? 0) === 0 ? <SettingsRow title={gt`Nothing here yet.`} /> : null}
        {data?.scratch.map((folder) => (
          <SettingsRow
            key={folder.name}
            title={folder.title}
            description={gt`${{ count: folder.files }} files · ${{ size: formatBytes(folder.bytes) }} · updated ${{ date: formatWhen(folder.modifiedAt) }}`}
            control={folder.active ? <Badge variant="warning">{gt`In use`}</Badge> : null}
          />
        ))}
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
  const slotWords: Record<string, string> = {
    now: "right now",
    tess_state: "how Tess is doing",
    scene: "what's around you",
    owner_mood: "your voice",
    profile: "about you",
    preferences: "how you like things",
    session_summary: "last session",
    memories: "memories",
    graph: "people and things mentioned",
    skills: "learned skills",
    dream_briefing: "briefing",
    project_memory: "this project",
    pending_notifications: "waiting updates",
  };
  const knobWords: Record<string, string> = {
    voiceBytes: "voice size",
    textBytes: "chat size",
    voiceItemBytes: "voice item size",
    textItemBytes: "chat item size",
    minRelevance: "minimum relevance",
    halfLifeHours: "fade time (hours)",
    dedupThreshold: "similarity cutoff",
    voiceTotalBytes: "voice total size",
    textTotalBytes: "chat total size",
    maxItems: "most items",
    enabled: "on",
    priority: "priority",
    trigger: "when",
  };
  const valueWords: Record<string, string> = {
    every_turn: "every message",
    session_start: "start of a session",
    relevant: "when it fits",
    notable: "when something stands out",
    true: "on",
    false: "off",
  };
  const words = (segment: string) =>
    slotWords[segment] ??
    knobWords[segment] ??
    humanizeKey(segment).replace(/^[A-Z]/, (letter) => letter.toLowerCase());
  const plainValue = (value: string) => valueWords[value] ?? value;
  return changed
    .map(([k, v]) => {
      const path = k
        .replace(/^(contextPolicy|retrieval)\./, "")
        .split(".")
        .map(words)
        .join(" · ");
      return `${path} ${plainValue(before.get(k) ?? "?")} → ${plainValue(v)}`;
    })
    .join(", ");
}

function ImproveTab({ prepared }: { readonly prepared: Prepared }) {
  const gt = useGT();
  const page = useServerResource(prepared, getTessRsiApprovalPage);
  const weekly = useServerResource(prepared, getTessMindWeekly);
  const rsi = page.data;
  const week = weekly.data;
  const proposalStatusLabels: Record<TessRsiProposalStatus, string> = {
    pending: gt`Waiting for you`,
    approved: gt`Approved`,
    rejected: gt`Rejected`,
    applied: gt`In use`,
    rolled_back: gt`Undone`,
  };
  const details = (proposal: TessRsiProposal) => {
    const changes = knobChanges(proposal.artifact);
    return changes ? (
      <details className="mt-1 text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">{gt`Technical details`}</summary>
        <p className="mt-1 break-words">{changes}</p>
      </details>
    ) : null;
  };
  return (
    <>
      <SettingsSection title={gt`Improvements`}>
        <SettingsRow
          title={gt`Pause all improvements`}
          description={gt`Stops Tess from trying anything new until you turn this off.`}
          control={
            <Switch
              aria-label={gt`Pause all improvements`}
              checked={rsi?.killSwitchEngaged ?? false}
              disabled={rsi === null || page.busy}
              onCheckedChange={(engaged) =>
                void page.act(() => setTessRsiKillSwitch(prepared, { engaged }))
              }
            />
          }
        />
        <SettingsRow
          title={gt`Improve memory recall`}
          description={gt`Tess tries small tweaks to how she picks memories and tests them on your past conversations. Nothing changes until you approve. This also runs on its own once a day while you're away.`}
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
                    title: gt`Finished`,
                    description:
                      run.cycle.variantsGenerated === 0
                        ? gt`Not enough conversations to learn from yet. Talk with Tess a while and try again.`
                        : run.proposals.length === 0
                          ? gt`Tried ${{ count: run.cycle.variantsGenerated }} changes; none did better than what Tess does now.`
                          : gt`Found a possible improvement. Review it below.`,
                  });
                })
              }
            >
              {gt`Try now`}
            </Button>
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Waiting for your approval`}>
        {rsi?.pendingProposals.length === 0 ? (
          <SettingsRow title={gt`Nothing waiting for you.`} />
        ) : null}
        {rsi?.pendingProposals.map((proposal) => (
          <SettingsRow
            key={proposal.id}
            title={proposal.title}
            description={proposal.summary}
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
                  {gt`Approve`}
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
                  {gt`Reject`}
                </Button>
              </div>
            }
          >
            {details(proposal)}
          </SettingsRow>
        ))}
      </SettingsSection>
      <SettingsSection title={gt`Past changes`}>
        {rsi?.recentProposals.length === 0 ? <SettingsRow title={gt`No changes yet.`} /> : null}
        {rsi?.recentProposals.map((proposal) => (
          <SettingsRow
            key={proposal.id}
            title={proposal.title}
            description={proposalStatusLabels[proposal.status]}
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
                  {gt`Undo`}
                </Button>
              ) : undefined
            }
          >
            {details(proposal)}
          </SettingsRow>
        ))}
      </SettingsSection>
      {week ? (
        <SettingsSection title={gt`This week`}>
          <SettingsRow
            title={gt`Times you corrected Tess`}
            control={<Badge variant="outline">{week.corrections}</Badge>}
          />
          <SettingsRow
            title={gt`Tasks finished`}
            control={<Badge variant="outline">{week.tasksCompleted}</Badge>}
          />
          <SettingsRow
            title={gt`Model requests`}
            description={gt`About ${{ tokens: compactNumber(week.modelCalls.inputTokens + week.modelCalls.outputTokens) }} tokens used`}
            control={<Badge variant="outline">{week.modelCalls.calls}</Badge>}
          />
          <SettingsRow
            title={gt`History check`}
            description={gt`Confirms Tess's improvement history hasn't been altered.`}
            control={
              <Badge variant={week.ledgerOk ? "success" : "error"}>
                {week.ledgerOk ? gt`Passed` : gt`Failed`}
              </Badge>
            }
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

const compactNumber = (value: number) =>
  new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value);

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
  const slotLabels: Record<string, string> = {
    now: gt`Right now`,
    tess_state: gt`How Tess is doing`,
    scene: gt`What's around you`,
    owner_mood: gt`Your voice`,
    profile: gt`About you`,
    preferences: gt`How you like things`,
    session_summary: gt`Last session`,
    memories: gt`Memories`,
    graph: gt`People and things you've mentioned`,
    skills: gt`Things Tess has learned to do`,
    dream_briefing: gt`Tess's briefing`,
    project_memory: gt`This project`,
    pending_notifications: gt`Waiting updates`,
  };
  const run = () =>
    void previewTessMindContext(prepared, { input, mode }).then(setPreview).catch(notifyFailure);
  return (
    <>
      <SettingsSection
        title={gt`Preview what Tess sees`}
        description={gt`Type a message to see what Tess would be given to answer it.`}
      >
        <SettingsRow
          title={gt`A message to Tess`}
          control={
            <ToggleGroup
              aria-label={gt`Context mode`}
              variant="segmented"
              value={[mode]}
              onValueChange={(next) => {
                if (next[0] === "voice" || next[0] === "chat") setMode(next[0]);
              }}
            >
              <Toggle value="voice">{gt`Voice`}</Toggle>
              <Toggle value="chat">{gt`Chat`}</Toggle>
            </ToggleGroup>
          }
        >
          <div className="flex flex-col gap-2 pt-2 pb-2">
            <Textarea
              aria-label={gt`A message to Tess`}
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
              {gt`Preview`}
            </Button>
          </div>
        </SettingsRow>
        {preview ? (
          <SettingsRow
            title={gt`What Tess would see`}
            description={gt`${{ size: formatBytes(preview.bytes) }}, put together in ${{ ms: Math.round(preview.ms) }} ms`}
          >
            <pre className={POLICY_PRE}>{preview.text}</pre>
          </SettingsRow>
        ) : null}
      </SettingsSection>
      {preview ? (
        <FoldedSettingsSection
          id="tess-context-decisions"
          title={gt`Why each item was included`}
          summary={gt`${{ count: preview.decisions.length }} items`}
        >
          {preview.decisions.map((decision) => (
            <SettingsRow
              key={`${decision.slot}:${decision.id}`}
              title={slotLabels[decision.slot] ?? humanizeKey(decision.slot)}
              description={decision.reason}
              control={
                <Badge variant={decision.included ? "success" : "outline"}>
                  {decision.included ? gt`Included` : gt`Left out`}
                </Badge>
              }
            />
          ))}
        </FoldedSettingsSection>
      ) : null}
      <FoldedSettingsSection
        id="tess-context-policy"
        title={gt`How Tess builds what she sees`}
        summary={gt`Advanced`}
      >
        <SettingsRow
          title={gt`Current rules`}
          description={gt`Changes to these rules are reviewed first. Version ${{ revision: settings.data?.revision ?? 0 }}.`}
        >
          <pre className={POLICY_PRE}>{prettyJson(settings.data?.contextPolicy ?? "")}</pre>
        </SettingsRow>
      </FoldedSettingsSection>
    </>
  );
}
