# Upstream sync report

**In progress:** this report covers only decisions made so far. The merge is not yet resolved or verified; entries and remaining commits require review before completion.

Fork base: `840d2e71a257253f63490bc44a24e443c64ac397`

Upstream: `d32cf83a4d97e70252a30e8b0961bb78d2ae2159`

Merge base: `b0bc7b53c0adce650f2f8c4065bd16420828a267`

| Feature or upstream change | Decision | Reason / remaining work |
| --- | --- | --- |
| Relay infrastructure and deployment changes, including `c3f945a901`, `25330c81fa` and `429cc0b468` | Removed | Tess deleted T3 Connect and its relay. The reintroduced relay directory and deployment workflow were removed; remaining references still need review. |
| Headless Connect enrollment (`370da66dec`) | Removed | It enrolls a host through the removed account and relay. The reintroduced host-enrollment, CLI, UI, contract and helper files were removed; references in conflicted files still need removal. |
| Account-based environment discovery (`6ae7dc6141`) | Removed | Tess pairs directly and does not have a T3 Connect account. Legacy saved-route decoding must remain so old catalogs can be cleaned up. |
| Connect transport fallback (`aab6588fc4`, `2de4d34308`) | Removed | The transport belongs to the deleted Connect client. Direct, Tailscale and SSH routes remain applicable. |
| Separate Nitro client changes | Removed | Tess's prior upstream merge retained `apps/mobile` and omitted `apps/mobile-nitro`. Nitro-only files and patches were removed; mixed mobile/Nitro changes still need review for their `apps/mobile` portions. |
| Marketing site (`7afb7e0143`) | Removed | Tess deleted the upstream marketing site. |
| Shared task-cache service (`f55cbd707b`) | Removed | Tess deleted that service. Local cached-test improvements remain to be checked independently. |
| Feedback reporting (`b4253b70f0`, `3d958ee7cd`, `b3903dc49a`, `4416e00420`) | Removed | Tess removed the agent feedback feature; its reintroduced server files were removed. |
| Lazy snooze and MCP setup dialogs (`17cc072f3f`) | Adapted | The lazy custom-snooze host is retained; the Connect-dependent MCP setup dialog, its store and the restored entry points were removed. |
| Custom desktop frontend (`7198bdf27e`, `74e7897565`) | Adapted | The new frontend selector is being retained with the existing Tess desktop link handling and without Clerk. The remaining desktop protocol and window conflicts need resolution and testing. |
| Mobile cold startup (`ac43523dc6`) | Adapted | The early startup path uses Tess's retained DPoP signer instead of the deleted cloud module and does not restore removed crash reporting. Mobile app and connection conflicts remain. |
| Thread links and prompt links | Adapted | Retained Tess and legacy link decoding while applying upstream's text and path handling; behavior still needs testing. |
| Speech playback (`66ff3db82e`) | Adapted | Started incorporating shared playback contracts alongside Tess voice. The `eleven` and `elevenlabs` credential paths, server layers, settings and client flows still need reconciliation to avoid duplicating Tess's existing voice functionality. |
| Apt mirror retry (`ab8bcf753f`) | Included | The retry applies to Tess's retained CI jobs. |
| Dependency and build configuration | Adapted | Retained Tess's private server package, voice and accessibility dependencies, and local test configuration alongside upstream's version, markdown and test-cache updates. Removed relay and Nitro-only configuration; lockfile and installation remain unresolved. |
| Linked environments always on (`7eb91c3ad8`) | Removed | Tess deliberately keeps an owner-controlled linked-environments switch and automatic-linking safeguards. Upstream's cleanly applied removals and managed-policy changes must still be reconciled across server, clients and contracts. |

`scripts/lib/tess-rebrand.ts` is absent from the fork base and has no history in the available repository. Tess's brand assets and identity are instead represented in the existing branding files and fork history, notably `4e358a55ef` and `8210143d49`.
