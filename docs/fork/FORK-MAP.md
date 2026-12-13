# What Tess keeps from the fork

Use this policy when bringing upstream changes into Tess. Keep Tess features and fixes, and carry
over upstream improvements that fit. In shared files, merge the relevant parts of both changes.
If a change has both a portable part and a dependency on something below, adapt the portable part.
Stop if the right resolution is unclear.

- **T3 Connect** was removed, including the hosted control plane, Clerk sign-in, passkeys, guest
  link creation, relay tunneling, and cloud draft archival. Keep LAN and Tailscale routes, SSH,
  local pairing, peer links, MCP OAuth, and self-update. Keep decoding and cleanup for old saved
  state and credentials. See [the Connect removal notes](README.md#t3-connect-is-deleted-not-switched-off).
  Keep the desktop preload and its bridge free of Connect build variables. Tess does not
  define them, so even reading one can prevent the local server connection at startup.
- **Distribution and CI** belong to Tess. Keep the fork's Nightly release, update feed, package
  identities, brand assets, CLI name `tess`, and local `tess-ship` setup. Carry over version
  bumps while keeping the app packages private and their Tess commands and repository intact.
  The fork uses regular CI and Windows tests. Upstream deployments, release trains, previews,
  store builds, marketing and hosted docs, the separate Nitro mobile app, the shared task cache,
  and contribution bots were removed. Tess still carries the existing mobile app and its shared
  client code.
- **Upstream feedback and npm publishing** were removed. Keep the fork's support guidance,
  launcher, service commands, and release-based updates.

## Rules for the daily resolver

1. Check every pending commit. Start from a three-way merge. For each conflict, compare the
   ancestor, Tess and upstream. Keep fixes across shared contracts, all supported clients,
   providers and server entry points, including recovery, keyboard access and translations.
2. Keep existing data readable. Never reuse a migration number, undo a security opt-in, replace
   the Tess update route or change workflow privileges. In the migration registry keep every
   shipped Tess number and name. Append new upstream entries in order using the next free
   numbers. The sync moves new migration files to those numbers before resolution. Match
   their imports, aliases, registry entries and upgrade tests to the new filenames. Stop if
   migration order, provider capabilities or security decisions cannot be verified from the code.
3. Adapt the portable part of mixed changes. Keep direct local, SSH and Tailscale connections,
   machine linking, voice, the effort selector and custom providers working. Never disable a
   test or discard a regression fix to get the merge through.
4. Reserve whole-file omissions for the paths below. Outside that list, only a policy-flagged
   file containing solely removed wiring can be omitted. List its path and reason in
   `omissions` in the resolution report. Use `hosted-connect`, `upstream-distribution` or
   `upstream-feedback`. A mixed file needs an adaptation. Put uncertainty in `blocked`.
5. Confirm the exact candidate and its parents. Account for the complete commit range and
   every net path. The daily workflow alone advances `main` and requests the Nightly update
   after verification. Classify adapted T3 features under **T3 upstream updates** and original
   fork work under **Tess updates**. See the [daily runbook](README.md#daily-upstream-sync).

## Paths kept at the Tess base

The workflow reads these Git pathspecs before checking for unresolved conflicts. A path absent in
Tess stays absent even when Git would apply the upstream change cleanly. Mixed implementation
files outside this list still get ordinary three-way merges.
Every path in `.github/` must match one of the two merge parents exactly.

Keep the fork's security and installation guidance. Shared code and other guides still carry
upstream fixes. Preserve Tess names and distribution URLs when resolving those files. The
Connect purge also removed the mobile environment-section and client relay registry tests,
plus the hosted MCP connection dialog. Mobile push registration needs the hosted relay.
Keep the unavailable notice in Notifications and leave out the deleted hosted legal page.
Tess moved the single-instance lock, link handling and their tests from DesktopClerk to
DesktopAppLinks. Port desktop startup and channel fixes there while leaving Clerk out.
Bring over portable notification handling,
saved preferences and accessibility fixes. The old wire-transfer report and its runner were
removed after the benchmark workflow was retired. Keep the existing mobile welcome flow.
If a package export points only at the removed welcome animation, remove that export too.
Tess owns the Nightly highlights, the Mac update manifest and the guides under `docs/fork/releases`.
Preserve effort controls and per-model choices, personal dictation models, and local voice settings
when adapting changes to shared files.

<!-- sync-paths:start -->

```text
SECURITY.md
.github/SECURITY.md
docs/user/install.md
:(glob).github/workflows/**
:(exclude).github/workflows/ci.yml
:(exclude).github/workflows/windows-tests.yml
.github/VOUCHED.td
.github/TRIAGE_EXEMPTIONS.td
.github/triage
.github/ISSUE_TEMPLATE
.github/pull_request_template.md
.agents/skills/contribution-triage
.github/actions/record-build-tag
.github/actions/eas-local-build
:(glob).github/scripts/*release*
:(glob).github/scripts/*relay*
:(glob).github/scripts/*preview*
:(glob).github/scripts/*vouch*
:(glob).github/scripts/asc-*
.github/scripts/mirror-play-apk.cjs
.github/scripts/pr-limits.cjs
.github/scripts/test-delta.cjs
.github/scripts/thread-transfer-report.cjs
.github/scripts/thread-transfer-report.test.cjs
.github/scripts/vercel-deployment-output.test.cjs
.github/scripts/workflow-credentials.test.cjs
apps/docs
apps/marketing
apps/mobile-nitro
apps/web/vercel.ts
infra/relay
infra/task-cache
.task-cache.json
:(glob)patches/*alchemy*
:(glob)patches/*clerk*
:(glob)patches/nitro-ui-*
:(glob)apps/desktop/src/**/[Cc]lerk*
:(glob)apps/desktop/src/**/DesktopClerk*
apps/mobile/clerk-theme.json
apps/mobile/src/components/ui/WelcomeIntro.tsx
packages/client-runtime/src/welcomeMotion.ts
apps/mobile/src/features/agent-awareness/registrationPayload.ts
:(glob)apps/mobile/src/features/agent-awareness/remoteRegistration*
apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx
apps/mobile/src/features/settings/components/SettingsLegalDocumentRouteScreen.tsx
apps/mobile/src/features/cloud
apps/mobile/src/lib/HostRequestsSection.tsx
apps/mobile/src/features/connection/CloudEnvironmentRows.tsx
apps/mobile/src/features/connection/environmentSections.test.ts
:(glob)apps/mobile/src/features/connection/ConnectDeviceApproval*
:(glob)apps/mobile/src/features/connection/connectDeviceApproval*
apps/mobile/src/state/relay.ts
:(glob)apps/server/src/cli/connect.*
:(glob)apps/server/src/cli/connectRequest.*
apps/server/src/cli/triage.ts
:(glob)apps/server/src/**/connectDevice*
:(glob)apps/server/src/cloud/CloudLink*
:(glob)apps/server/src/cloud/ConnectReachability*
:(glob)apps/server/src/cloud/HostEnrollment*
:(glob)apps/server/src/cloud/ManagedEndpointRuntime*
:(glob)apps/server/src/cloud/RelayClientLedger*
:(glob)apps/server/src/cloud/managedTunnelStartup*
:(glob)apps/server/src/cloud/relay*
apps/server/src/cloud/cliAuthHtml.ts
apps/server/src/cloud/CliTokenManager.ts
apps/server/src/cloud/config.ts
:(glob)apps/server/src/cloud/environmentKeys.*
apps/server/src/cloud/http.test.ts
:(glob)apps/server/src/cloud/publicConfig.*
apps/server/src/guest
apps/server/src/relay
apps/server/src/persistence/AuthConnectDevices.ts
apps/server/integration/wireTransferBenchmark.integration.test.ts
:(glob)apps/server/integration/WireTransferBenchmarkReport.*
apps/server/scripts/acp-thread-spawn-helper.c
apps/server/src/feedback
apps/server/src/triage
:(glob)apps/server/src/cli/triage*
:(glob)apps/server/src/cli/up.connect.*
apps/server/src/mcp/ToolFailures.ts
apps/server/src/mcp/toolkits/feedback
:(glob)apps/server/src/cli/feedback*
apps/web/src/cloud
apps/web/src/components/clerk
apps/web/src/components/cloud
apps/web/src/components/ConnectDeviceApprovalCoordinator.tsx
apps/web/src/components/mcp/UseInAnotherAppDialog.tsx
apps/web/src/components/mcp/useInAnotherAppDialogStore.ts
apps/web/src/components/onboarding/DesktopSignInStep.tsx
apps/web/src/components/chat/FeedbackRequestCard.tsx
packages/client-runtime/src/relay
packages/client-runtime/src/connection/registry.test.ts
:(glob)packages/client-runtime/src/**/relayDiscovery*
:(glob)packages/client-runtime/src/**/connectMcpApproval*
:(glob)packages/client-runtime/src/**/connectDeviceNotices*
packages/client-runtime/src/feedbackRequest.ts
packages/contracts/src/agentFeedback.ts
packages/contracts/src/relay.ts
packages/contracts/src/relayClient.ts
:(glob)packages/contracts/src/relayHostRequests.*
:(glob)packages/shared/src/connectAuth*
:(glob)packages/shared/src/hostRequest.*
:(glob)packages/shared/src/relayAuth*
:(glob)packages/shared/src/relayClient*
:(glob)packages/shared/src/relayJwt*
:(glob)packages/shared/src/relaySigning*
:(glob)packages/shared/src/relayTracing*
:(glob)packages/shared/src/relayUrl*
scripts/npm-launcher
:(glob)scripts/build-npm-launcher*
:(glob)scripts/generate-release-notes*
:(glob)scripts/write-fork-release-notes*
:(glob)scripts/notify-discord-release*
:(glob)scripts/resolve-previous-release-tag*
scripts/aur-release.test.ts
scripts/metrics
evals/workflow-authoring
evals/test-signal
evals/voice-cleanup
evals/thread-titles
evals/mcp-tool-use/cases/agent-feedback.ndjson
docs/internals/06_t3-connect.md
docs/operations/03_release.md
docs/operations/05_relay-observability.md
docs/fork
scripts/fork
```

<!-- sync-paths:end -->
