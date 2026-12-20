# Provider lifecycle map

This maps what a "provider" is on one machine, how that appears on linked machines, and what each
kind of delete really does today. It exists so the Providers page can show one honest action
instead of several partial ones.

Words used here:

- **Provider instance**: one entry in `settings.providerInstances`. Its id is the identity. It owns
  a driver, a display name, an on/off switch, and at most one sign-in.
- **Account**: what that sign-in belongs to (email, workspace, plan, or a CLI login). Tess has no
  account object of its own; a second account is normally a second provider instance.
- **Home / worker**: a home sends sign-ins to a worker (see `docs/user/remote-access.md`).
- **Sync on**: for this pair, sign-in sync is allowed (full-access link, sharing allowed, receiver
  accepting). **Sync off**: any one of those is false.
- **Settings sync**: provider instances are also copied between connected machines by
  `planProviderInstanceSync` (`packages/client-runtime/src/state/sharedSettings.ts`). It is separate
  from sign-in sync and follows the home roster.

## States on one machine

Tess shows one row per instance. The state comes from that machine's live provider snapshot
(`ServerProvider`: `installed`, `auth.status`, `auth.email`/`label`, `enabled`).

| State                 | Stored as                                                                                 | What the Providers page shows                                                                                                                               |
| --------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not installed         | Instance exists and is on; the CLI probe found no binary                                  | "Not found" / "Not installed". The row can offer Install or a vendor link.                                                                                  |
| Installed, signed out | `installed: true`, `auth.status: "unauthenticated"`                                       | "Not authenticated" or "Not signed in". Sign-in / Connect is offered.                                                                                       |
| Signed in             | `auth.status: "authenticated"`                                                            | "Authenticated · <method>" plus the account email or label when the driver reports one.                                                                     |
| Multiple accounts     | Several instances with the same driver (or several ACP instances with the same `agentId`) | Several rows, grouped by driver on the overview. Which logins are actually separate depends on the driver (see below).                                      |
| Disabled              | `enabled: false`, or `config.enabled: false`, or a driver that defaults off               | "Disabled" / "Turned off". The CLI may still be installed and signed in; Tess just will not run it.                                                         |
| Removed here          | Id in `removedProviderInstanceIds`, no entry in `providerInstances`                       | Not an account row. For an extra instance the row disappears. For a built-in default the slot can still be listed, but it does not run until enabled again. |

Which "multiple accounts" are really separate:

- **Codex**: the default `codex` uses `CODEX_HOME` (normally `~/.codex`). An added ChatGPT account
  is a `codex_<uuid>` instance with its own auth overlay under Tess's state directory. The CLI,
  runtime and session history are shared; the sign-in is per instance.
- **Antigravity**: each instance gets its own profile directory under
  `<state>/providers/antigravity/<instance>`. Accounts are separate. `antigravity_2` is only the
  collision suffix `deriveAvailableInstanceId` adds when a label repeats; it is not a special kind
  of provider.
- **Claude**: extra instances exist, but unless an instance sets its own `homePath`
  (`CLAUDE_CONFIG_DIR`) they share the OS keychain entry or `~/.claude/.credentials.json`. Signing
  out one signs out all Claude instances that share that storage.
- **ACP registry**: an instance is the agent id plus a local command. Two instances with the same
  `agentId` share that agent's own login. A `local`-source instance cannot run anywhere else.
- **Qoder / Devin / most others**: one instance. Qoder's Tess personal access token is a setting;
  a `qodercli login` is separate and stays on that machine. Devin keeps
  `~/.local/share/devin/credentials.toml`.
- **Codex Hub (CLIProxyAPI)**: the accounts live on the hub, not in Tess. Tess lists them through a
  `usageLimitSources` entry of kind `cliproxy`, and threads usually reach the same hub through a
  Codex instance with `OPENAI_BASE_URL`. The hub picks the account per request.

## How a linked machine shows the same provider

Each machine reports its own snapshot. The Providers page lets you pick a machine at the top; the
overview also collects all reachable machines per provider. A linked machine appears as:

- **Offline** when its link is down.
- **Not present** when it has no instance for that provider.
- **Not installed / Not signed in / Disabled / Ready** from its own snapshot, with its own account
  email or label.
- **A copied sign-in** when the sign-in arrived from another machine: the overview names the source
  and time (`syncedFrom` / `syncedAt`). A sign-in changed locally on the receiving machine stops
  being a copy; Tess keeps the local one.

What actually travels, and what stops it:

| Thing                                         | Guards                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider instance (name, on/off, safe config) | Settings sync. Source instance `syncToLinkedMachines` on, an existing recipient copy still on, home roster and primary allow the pair, and the recipient can run that driver. **Adds and turns on only. Never removes or turns off.**                                                                                                                                           |
| Sign-in (file, keychain, or Tess secret)      | Home's full-access link with `providerLoginSync` on, **or** home-wide `providerSignInsToWorkers`; sender instance on and `syncToLinkedMachines` on; receiver's `providerSignInSource` accepts that home (or is `linked`), receiver instance exists, on, and `syncToLinkedMachines` on; provider support is `synced`, not `sign-in-here`; the link is reachable and not expired. |
| Removal of a copied sign-in                   | Only `removeFromLinkedMachines`, which takes back bytes this machine sent and still match. Works even after the sender or receiver turns sharing off; needs the machine reachable. Leaves the instance and CLI installed and keeps a sign-in changed on the receiver.                                                                                                           |

The switches people actually meet:

- **Share this account** (home side) and **Receive sign-in** (worker side) are the same stored flag,
  `syncToLinkedMachines`. Off means "no future copies in that direction"; existing copies stay.
- **Link permissions → <link>** is `providerLoginSync` per link. Off stops this home sending over
  that link, but **Send sign-ins to every worker** (`providerSignInsToWorkers`) overrides it for
  every full-access worker that lists this home.
- **Provider sign-ins** on a worker can be **Off**, **Automatic**, or pinned to one home (with
  backups). Off keeps existing accounts signed in; it does not delete them.
- A non-empty **home roster** (`homeEnvironmentIds`) makes only listed homes sources, and refuses
  sign-ins from anyone else.
- Turning a provider **off** on one machine is local only. Settings sync will turn it back on from a
  home unless the local instance was explicitly turned off (`enabled: false`) — in that case the
  plan leaves it alone.

## Delete matrix

Rows are what is being deleted. Columns are the choices the page should offer. "This machine" means
the machine currently selected in Providers.

|                                                                                                                                                    | Remove from Tess only (keep CLI and login)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Also sign out on this machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Also uninstall and delete local data on this machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Also on synced machines                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A provider instance** (Qoder, Devin, one Codex account, one Antigravity account, one ACP instance)                                               | **Local:** deletes the settings entry, its project switches, and model preferences (today the preferences are left behind); adds a removal tombstone; stops that provider's running sessions, keeps thread history. CLI, sign-in files, keychain, Tess secret, usage history and Tess-managed runtime stay. **Linked, sync on:** nothing is removed. Other machines keep their instance and sign-in. This machine stops sending that instance or its sign-in. A copied sign-in already there stays. **sync off:** nothing changes. **Undo:** add the same instance again (clears the tombstone) or enable it from a home after adding it; because the CLI and login stayed, it usually comes back signed in. | **Local:** runs the driver's own logout (Codex, Claude, Antigravity, ACP, or the Tess secret binding), stops threads sharing that sign-in, and leaves the instance, CLI, settings and usage history in place. The row becomes "Not signed in". **Linked, sync on:** no logout is sent. Copies already delivered stay signed in. If this machine is the home, the next sync sends nothing but does not remove the receiver's copy. Another home may still deliver a sign-in to that worker. **sync off:** nothing. **Undo:** sign in again. For Claude or an ACP agent sharing one login store, this signs every Tess instance on that store out; for Codex it is only that instance's auth overlay. | **Local:** needs the new delete service. Signs out first, removes the Tess-managed runtime only when Tess installed it (Codex managed runtime, Antigravity, Devin/Muse local installs, ACP managed binary), deletes Tess's per-instance data (Codex shadow home, Antigravity profile), and deletes a vendor credential/file only when this instance owns it. Shared vendor data (the default `~/.codex`, a shared Claude login, an ACP agent's global login) is never silently deleted. Settings are removed as in the first column. **Linked, sync on:** nothing is propagated without the new hook below. **sync off:** nothing. **Undo:** reinstall and sign in again; deleted local data cannot be restored. The confirmation must say that. | **Local:** runs whichever of the first three choices was picked. **Linked, sync on:** today only the first column can reach other machines, and only through **Remove copies from linked machines** (unchanged copies, full-access links, machine must be reachable). Their instances, CLIs and data stay. Full "same choice there" needs the new removal hook. **sync off:** the copy removal still works for copies this machine sent; anything else waits for a link. **Undo:** add/reinstall/sign in on each machine. Removed copies can be re-sent by syncing again. |
| **One account of a multi-account provider** (a `codex_<uuid>` account, `antigravity_work`, an extra Claude account, an ACP sibling, a hub account) | **Local:** the same as the row above, for that one instance id only. Sibling accounts keep their settings and sign-ins where their storage is separate (Codex overlay, Antigravity profile). For Claude and ACP siblings that share one login, removing the instance leaves the shared login for the siblings. **Linked, sync on:** only that instance id can be removed by copy removal; siblings are untouched. **sync off:** nothing. **Undo:** re-add that account; for Codex and Antigravity it may still be signed in; Claude/ACP siblings were never signed out.                                                                                                                                      | **Local:** signs out only that instance when storage is separate; signs out every sibling sharing the same Claude or ACP login. **Linked, sync on:** no logout is sent; siblings and copies elsewhere stay signed in. **sync off:** nothing. **Undo:** sign in again (and expect the other siblings to need it if the login was shared).                                                                                                                                                                                                                                                                                                                                                            | **Local:** the same per-instance deletion. For Codex it removes only the shadow overlay; the shared session history under `CODEX_HOME` is kept. For Antigravity it removes only that profile. For Claude/ACP it cannot remove a shared login without affecting siblings, so it must warn and leave it unless the user explicitly signs out all of them. **Linked, sync on:** nothing without the hook. **sync off:** nothing. **Undo:** add the account, reinstall if needed, sign in.                                                                                                                                                                                                                                                           | **Local:** the chosen base action for that account. **Linked, sync on:** remove that account's copies only; siblings stay. **sync off:** only copies from this machine can be taken back. **Undo:** add the account and sign in again.                                                                                                                                                                                                                                                                                                                                    |
| **A Codex Hub account** (CLIProxyAPI)                                                                                                              | **Local:** Tess cannot remove this from itself; the account lives on the hub. Removing the hub's entry from Tess leaves the account on the hub. **Linked:** every machine pointed at that hub sees the same accounts; nothing is copied per machine. **Undo:** not applicable inside Tess.                                                                                                                                                                                                                                                                                                                                                                                                                   | **Local:** not a Tess sign-in. Signing out means removing the account on the hub. **Linked:** that removes it for every app and machine using the hub, including outside Tess. No Tess switch prevents this. **Undo:** sign in at the hub again.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | **Local:** the hub's data is not on this machine; do not offer uninstall here. Remove the hub source in Tess (stops Usage readings and any provider pointed at it) or manage the hub itself. **Linked:** hub removal affects every machine using that hub. **Undo:** re-add the hub source and sign in at the hub.                                                                                                                                                                                                                                                                                                                                                                                                                               | **Local:** same. **Linked, sync on/off:** no difference; the hub is shared, not copied. Removing an account there is immediately visible everywhere. **Undo:** sign in at the hub again.                                                                                                                                                                                                                                                                                                                                                                                  |

Notes that apply to every cell:

- Deleting a **built-in default** provider today is not the same as deleting an extra instance.
  The page only offers **Reset** for `codex`, `claudeAgent`, and other built-in slots. Reset removes
  the saved settings and adds the tombstone, but the provider slot can stay listed and turned off.
  There is no way to make that slot disappear. That is the biggest reason delete feels impossible.
- **Threads** stay readable after any choice. Only running sessions that use the deleted sign-in
  stop.
- **Usage history** is not a sign-in copy. It stays in Tess unless the user separately deletes
  history; say so rather than implying "all data" includes it.
- **A copied sign-in is not the same as an installed provider.** Deleting the copy leaves the
  worker's CLI and its instance. Removing the instance on the worker is a separate action.
- **Deleting a provider does not delete hub accounts, model favorites, or another machine's data**
  unless a choice explicitly says so.
- **A removed instance is tombstoned** (`removedProviderInstanceIds`). Settings sync will not
  recreate it, and an incoming sign-in for it is reported as "removed-here". Adding it by hand
  clears the tombstone.

## Why duplicates exist today

Tess identifies a provider by **instance id**, not by CLI or account. Several features produce more
than one instance for the same app:

1. **Legacy ACP registry ids kept on purpose.** On load, `migrateRetiredProviderInstances`
   (`apps/server/src/serverSettings.ts`) rewrites old registry instances to native drivers but keeps
   their ids. `acpRegistry_devin` becomes driver `devin`; `acpRegistry_qoder_cli` becomes driver
   `qoder`; `acpRegistry_mistral-vibe` becomes `mistral`. A new Devin or Qoder instance uses the
   default id `devin` / `qoder`, so both rows point at one CLI and one login. The id was kept so
   saved model selections and threads keep routing.
2. **ACP registry grouping uses `agentId`.** The overview folds `acpRegistry` instances by
   `agentId`, so two registry instances for the same agent look like one provider there, while the
   machine list still shows two instances. After migration the same pair is driver-equal but keeps
   two rows.
3. **Multi-account is modeled as multiple instances.** `codex_<uuid>` (added ChatGPT account),
   `antigravity_<label>` and its `_2` collision suffix, extra Claude instances, and ACP siblings
   all appear as separate rows. That is correct data, but the page does not group them under one
   provider, so it looks like duplication.
4. **A hub is represented twice.** A CLIProxyAPI hub appears as an external usage source with its
   accounts (Usage → Limits) and, usually, as a Codex provider instance with an
   `OPENAI_BASE_URL`. Neither is a duplicate of the other: one reads accounts, one runs threads.
   The accounts themselves are never Tess instances.
5. **Copies.** A synced instance keeps the same id on the worker, with provenance shown as "from
   <machine>". It looks like a duplicate name until you read the source line.

The overview already groups by driver (and by agent id for `acpRegistry`), but the machine's
Providers list is flat. The overview also can only fold what it knows; two instances of one driver
with different labels still read as two accounts, which is the honest description.

## Gaps this map found

- No delete for built-in default providers, only reset; the slot remains.
- One hidden "More actions" menu mixes "Remove this account", "Remove from <machine>", and "Remove
  copies from linked machines". The last is the only one that touches another machine.
- Deleting an instance does not remove its model preferences (orphaned
  `providerModelPreferences[id]`), its Tess-managed runtime, its per-instance data directory, or its
  vendor sign-in. Only ACP-managed binaries are cleaned up today.
- `removeFromLinkedMachines` returns a count, not per-machine outcomes, so the UI cannot name the
  machines it changed or explain a partial failure.
- Settings sync never propagates a removal or a turn-off. That is deliberate (no silent deletion),
  but it means "delete everywhere" has no path today.
- Sign-out can affect siblings that share a CLI login (Claude by default; ACP agents with the same
  agent id). The page does not warn.
- Hub account removal is a hub-wide destructive action with no Tess confirmation of its scope, and
  it is disconnected from the provider row people think of as "the provider".

## What phase 2 needs from the server and the sync engine

Single server service, used by RPC and an MCP tool (per `AGENTS.md` → Agents); no inline handler:

```
ProviderLifecycleService.describe(instanceId) -> {
  instances and accounts on this machine,
  whether Tess owns the runtime and the per-instance data,
  whether the sign-in storage is shared with sibling instances,
  reachable full-access links, their labels and whether they accept sign-ins,
}
ProviderLifecycleService.remove({
  instanceId,
  fromTess: true,
  signOutHere: boolean,
  uninstallAndDeleteDataHere: boolean,
  linked: "none" | "copies" | "same-choice",
}) -> per-machine results
```

Local order: stop sessions → (optional) logout → (optional) remove runtime and delete owned data →
remove settings/tombstone → (optional) remove copies. Report each machine separately.

Sync hook needed (fence: owned by the sync helper, not this branch):

- Today `removeFromLinkedMachines` only revokes unchanged copies. A full removal needs a payload
  variant, for example `action: "remove"` with `scope: "instance"` plus flags for logout and
  install/data removal. The receiver must apply only what its own policy allows, write its
  `removedProviderInstanceIds` tombstone, and return per-instance results. Unreachable machines
  need a pending marker so a later contact completes the same removal, or the confirmation must
  say they were skipped.
- Without that hook, phase 2 can offer: remove from Tess here, sign out here, uninstall and delete
  data here, and remove unchanged copies from linked machines. The confirmation must say that other
  machines' instances, CLIs and data are untouched.

A confirmation should read like this, not like a generic "are you sure":

> Remove Devin from this Mac?
> • This Mac: settings, Tess-managed install and `~/.local/share/devin` sign-in will be deleted.
> Running threads using it will stop. Thread history stays.
> • Linked machines: 2 reachable. Their Devin instances and installs stay. Unchanged sign-ins this
> Mac sent will be removed.
> • Cannot undo: the local sign-in and install cannot be restored. You can add Devin again and sign
> in.

## Phase 2 page shape

- One row per provider (driver, plus `agentId` for ACP), with its accounts as children. Fold
  migrated `acpRegistry_*` instances into their native driver row and label the old id as
  "registry (legacy)" with a one-line reason.
- One delete action on the provider row and on each account row. It opens the matrix choices, then
  the exact-scope confirmation above. Keep "turn off" separate from "remove".
- Explain a copied account ("from <machine>") and a shared login ("also signs out your other Claude
  accounts on this machine") inline.
- Keep hub accounts under Usage → Limits with their hub-wide warning; do not offer provider delete
  for them.

## Phase 2 decisions

These are the choices the page, the settings loader and the lifecycle service now make. Each one
closes a gap listed above; the sync engine itself is unchanged.

- **Fold legacy ids once.** `acpRegistry_devin` folds into `devin` and `acpRegistry_qoder_cli` into
  `qoder`, from one table in `packages/contracts/src/providerInstance.ts`. Folding runs on the raw
  settings file before driver migration rewrites a registry entry's config, so keys the legacy entry
  carried (for example a hand-written `binaryPath`) survive into the target. The target entry always
  wins a clash; environment variables merge by name. Stored selections, `providerModelPreferences`,
  per-project switches, role pins and `subscriptionProviderInstanceId` move with the instance.
  Folding never recreates a target that is already tombstoned.
- **A built-in default has a real delete.** Delete removes the settings entry, per-project switches
  and `providerModelPreferences[id]`, and adds the id to `removedProviderInstanceIds`; the slot stays
  hidden until Add provider clears the tombstone. Thread and usage history stay. Reset is separate
  and keeps project switches and model preferences.
- **Reset only resets.** It no longer clears `providerModelPreferences` or per-project provider
  switches for built-in slots.
- **Removal is a plan, not a single transaction.** The order is sign-out → uninstall-install →
  remove-settings → remove-managed-binary (ACP managed installs only) → delete-local-data. Every
  planned step runs and reports `done`, `skipped` or `failed`; a failed settings removal stops the
  later destructive steps because the provider is still configured. The dialog shows the per-step
  notes in its toast.
- **Uninstall respects a shared runtime.** When another enabled instance of the same driver uses the
  managed runtime (Codex `setupMode: "managed"`, Antigravity without its own binary), `describe`
  names those siblings and the uninstall choice is disabled. The same plan guard refuses to remove
  the shared CLI. Removing an ACP managed binary follows the settings removal and only runs when the
  user picked uninstall.
- **Owned data uses the driver's own path rules.** Codex data is resolved through
  `resolveCodexHomeLayout` / `resolveManagedCodexHomeLayout`; the built-in `codex` home is never
  deleted, a hand-picked shadow home is deleted only inside the state directory, and a shadow home
  another Codex instance resolves to is kept. Antigravity deletes only its per-instance profile.
- **"Add here" acts on the home machine.** It restores the driver's default slot when the home still
  shows it. If the home deleted that slot, it opens Add provider on the home instead of dead-ending.
  Drivers without a default instance open Add provider on the home. A provider that exists only on
  one other machine gets "Add here" and "Remove there"; with several accounts, "Remove there"
  lists each account so the user picks one.
- **Usage ignores hidden slots.** `effectiveInstanceEntries` skips `removedProviderInstanceIds`, so a
  deleted default does not keep contributing usage rows.
- **Only local removal exists today.** The service reports linked machines as `not-supported`; the
  page still offers "Remove copies from linked machines" through the existing sync path. Unused
  exports from the provider-sync contract stay in place so the sync branch can reconcile them at
  merge.
