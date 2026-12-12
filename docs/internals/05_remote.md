# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and HTTPS reverse proxies change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Registration alone turns nothing on.** Public peer-link registration never enables Linked
  environments; only redeeming the pairing code for the link does, so the owner's off switch sticks.
- **A newly linked machine is introduced to the mesh.** Linking a machine at full access offers
  it, both ways, to every other machine linked at full access, without a pairing code per pair;
  each receiving machine creates its link itself after its own checks (see
  [environment auth](./04_environment-auth.md#non-standard-principals)). Both machines are
  preflighted and both codes minted before either offer is delivered, so a refusal on either
  side—its automatic-linking switch off, or its owner removed the other machine there—creates
  neither link and delivers no code. Automatic links are marked with the introducing machine
  in Connections. Unlinking a machine here also revokes the peer-link sessions it holds here,
  and an undelivered introduction backs off, then stays visibly skipped.
- **A host-held GitHub App brokers repository reads.** A machine the host approved may refresh
  short-lived installation tokens for the one repository through the host's broker
  (`/api/github-app/installation-token`, full-access peer links only—the one `mcp-client` route
  outside `/mcp`); the app key never leaves the host. Unlinking a peer revokes its grant, so
  relinking needs fresh approval, and an owner reset deletes the app record, its secrets, and all
  grants.
- **Provider sign-ins sync between full-access links.** A provider instance's login
  credentials cross only to linked environments at full access, over an encrypted
  handoff the receiver prepares, and only when the instance has not opted out
  (`syncToLinkedMachines`, default on), and a linked machine can be marked
  never to receive them (`providerLoginSync` on the link). A link made by hand
  starts on; a link another machine introduced starts off, because the owner may
  have kept that machine from sign-ins on the introducing side. A machine with
  sign-ins off still gets install tells. The receiver answers at once and installs
  a missing CLI in the background (never over an existing one, never on removal).
  The newest real change wins: a file's mtime, a Keychain item's own change date,
  or, for bytes still equal to what a peer sent, that peer's time; written files
  keep the sender's mtime and equal bytes are never rewritten, so two-way links
  settle instead of bouncing. A signed-out or malformed credential never wins.
  Each machine sends a link only what changed since that link last took it.
  The receiver records what each sender wrote; removal (unlink, or the
  provider's switch) deletes only those, and only while they still hold the
  sender's bytes. A sender that unlinked while the receiver was off is
  detected at start only when it has no link here and its link session here
  has ended, so a one-way link keeps its sign-ins across restarts. Providers
  whose login cannot be copied safely (device-bound or profile-scoped tokens)
  are sign-in-on-this-machine instead; the map, and the reason, live in
  [`providerCredentialMap.ts`](../../apps/server/src/provider/providerCredentialMap.ts).
  API keys held as settings secrets ride the same handoff; the receiver adds
  the instance's secret fields (as stored-secret markers) so its provider reads them.
- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
