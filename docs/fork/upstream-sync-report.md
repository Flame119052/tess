# Upstream sync report — incomplete

- Fork base: `c18fbcb93a2b761ced67bb2f64b01d1ace4be063`
- Upstream: `001eb03d611d067bc8bd923d210f9f93ec5bb8e5`
- Merge base: `b0bc7b53c0adce650f2f8c4065bd16420828a267`

This is a partial record of the portions examined so far, not a completed review of the 918
upstream commits. The merge has unresolved conflicts and these decisions have not been verified.

| Upstream change or portion | Status | Reason and remaining work |
| --- | --- | --- |
| Connect host enrollment (`370da66dec`) | Removed | Tess removed Connect, its relay, and the corresponding account enrollment flow. Remaining conflicted entry points still need review. |
| Connect account auto-discovery (`6ae7dc6141`) | Removed | Tess uses direct, Tailscale, and SSH routes; legacy relay catalog decoding must remain for cleanup. |
| Relay service and relay-only changes | Removed | Tess intentionally removed the deployment; shared portions of mixed changes still need review. |
| Marketing site | Removed | Tess intentionally removed the upstream marketing application. |
| Nitro mobile trial | Removed | Tess does not contain the trial application. Mixed changes to the maintained mobile client and shared code still need review. |
| Shared task cache (`f55cbd707b`) | Removed | Tess removed the remote task-cache service. The independent local cached-test improvements still need review. |
| Desktop thread pop-outs (`194c0fba61`) | Adapted | The desktop window handler and portal context were combined with Tess's existing voice HUD; remaining settings, translations, and behavior need integration and testing. |
| Updating a disabled host (`5613d5b3a3`) | Adapted | Preserve the disabled state while clearing the compatibility block, without Connect discovery. |
| Direct large uploads (`8b316f9f3c`) | Adapted | Route classification retains direct and SSH behavior without a relay route. Server, client, and contract changes still need integration and testing. |
| Antigravity quota window order (`a6e1515eac`) | Adapted | Retain Tess's pooled-account handling alongside upstream window ordering. The remaining quota changes need review. |
| Favorite model aliases (`e06fbd9589`) | Adapted | Keep the upstream favorite-alias logic alongside Tess's owner-settings migration. Other affected files still need review. |
| Folded-turn wire improvements (`dd0f472a53` and follow-ups) | Adapted | Use upstream's shared fold logic while retaining Tess's removal of feedback requests. Remaining orchestration conflicts need review. |
| Localized prompt-link length (`ef18c80d5d`) | Adapted | Keep locale-aware formatting and Tess branding. Catalogs still need regeneration. |

All other upstream changes remain pending review. Installation, typecheck, `check:changed`, and
real-client verification have not run; do not treat this merge as complete.
