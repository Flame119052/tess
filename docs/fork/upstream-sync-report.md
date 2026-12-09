# Upstream sync report (in progress)

Fork base: `d55fb2fc05103fdc19dbe49005e5bf530629b0f9`  
Upstream: `3f3643b93ee62e1eb509270f9c280890fb3fca96`  
Common ancestor: `b0bc7b53c0adce650f2f8c4065bd16420828a267`

This report is incomplete. The remaining upstream commits and merge conflicts still need review;
the decisions below are provisional until the merge and verification are complete.

| Upstream change | Status | Integration decision |
| --- | --- | --- |
| `dd0f472a53` deferred folded-turn replies | adapted | Use upstream's shared reply-selection implementation, which retains the fork's earlier selection behavior and adds async-reply handling. |
| `82a879acd9` Antigravity CLI updates | adapted | Combine upstream's post-drain version and installation rechecks with Tess self-updaters and unattended compatibility checks. Tests are not yet runnable. |
| `7198bdf27e` custom desktop frontend | adapted | Keep the custom frontend without restoring the removed Clerk bridge. Desktop translations and verification remain unresolved. |
| `194c0fba61` desktop thread pop-outs | adapted | Combine upstream's ticketed thread pop-outs with the existing Tess voice HUD window. The integrated behavior has not yet been tested. |
| `3520bf5c44` pairing through T3 Connect | skipped | This requires Connect, which the fork deliberately removed. Direct, Tailscale, SSH and local pairing must remain supported. |
| Upstream mobile Nitro app and changes | pending | The earlier fork merge removed the trial app. This merge restored only changed fragments, and its nested modules are not in the current workspace. The missing files, workspace configuration and Connect dependencies require a full reconciliation before it can build. |

`vp i` is blocked by the incomplete mobile Nitro workspace. `vp run typecheck` and
`vp run check:changed d55fb2fc05103fdc19dbe49005e5bf530629b0f9` have not passed.
