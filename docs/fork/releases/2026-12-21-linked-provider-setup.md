## Tess updates

- **Nexus** Sign in under Settings → Sharing & access, connect OpenCode and choose Enable Nexus. Usage limits now show the percentages Nexus reports.
- **MiniMax Code** Tess checks the local sign-in and upgrades compatible older profiles. Sync keeps the region and leaves sign-in on each machine.
- **Qoder** Compatible Qoder CLI profiles upgrade automatically. Sync can send the profile without a token, and Usage shows the balance when Qoder supplies a total and credits left.
- **Linked sandboxes** Tess now updates running Instabox servers after the Mac updates and retries when busy work finishes.

## Connecting your machines

Choose a machine in Sharing & access. Sign in to Nexus there and run `nexus opencode` on the same machine. Refresh and enable Nexus. A single matching Nexus profile can take over saved Nexus model choices from OpenCode. Other OpenCode choices stay in place.

Sync sends provider settings. For machine-local accounts, sign in on each receiving machine. Allow usage access under Providers to see reported limits. For MiniMax versions that omit quota information, open `mcode` and enter `/usage`. You can disable each provider under Providers.
