# Managed policy

Administrators can use a managed policy to set defaults, lock preferences, and cap permissions, providers, and remote access. The Tess server applies it to every connected client.

## Roll out a policy

1. [Write a JSON policy](#write-a-policy). Local users can read it, so keep credentials in their usual secret store.
2. Run `tess policy check policy.json`.
3. Install through MDM, GPO, or [one supported file location](#where-the-policy-goes).
4. Restart the Tess server to load the new policy.
5. Confirm the loaded policy with `tess policy show`.

## Write a policy

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/t3",
  "settings": {
    "defaultRuntimeMode": { "value": "approval-required", "locked": false },
    "enableAgentBrowserAccess": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop", "local-browser"]
  }
}
```

Provide `schemaVersion` and `organization`. Settings shows the organization's name and optional `supportUrl` near locked controls.

## Where the policy goes

Configure one policy source per host. Tess refuses to start with both native and file configuration.

| OS          | Native policy                                                                     | Policy file (admin-writable only)                 |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| **macOS**   | Device configuration profile for `com.t3tools.t3code`                             | `/Library/Application Support/T3Code/policy.json` |
| **Windows** | GPO template or `Policy` (`REG_SZ`) under `HKLM\SOFTWARE\Policies\T3Tools\T3Code` | `C:\Program Files\T3Code\policy.json`             |
| **Linux**   | —                                                                                 | `/etc/t3code/policy.json`                         |

- Create `macos/t3code.mobileconfig` with `tess policy templates <dir> --policy policy.json`, or use `plutil -convert xml1 -o com.t3tools.t3code.plist policy.json`. Deploy a single device profile. Use a policy file if the settings need `null`.
- Run `tess policy templates <dir>` to generate `windows/t3code.admx` and `windows/en-US/t3code.adml`. Import into PolicyDefinitions or Intune, find the generated template under **Computer Configuration → Administrative Templates**, and set **Organization**. Run `gpupdate /target:computer /force`, then restart Tess.
- Set registry `Policy` (`REG_SZ`) to JSON on one line. Use this or GPO template values as the policy source.

## Check what the server loaded

Run `tess policy show` as the Tess server user to see the policy, fingerprint, and whether the server loaded it. After a change or removal, restart the app or use `tess service restart`. Removing the policy restores per-user values.

If Tess cannot read or parse the policy, sees an unknown key, or finds conflicting sources, it refuses startup. Run `tess policy check` before rollout and upgrade servers before using newer keys.

## Settings

List supported `settings.json` paths and defaults with `tess policy settings`.

- Set `"locked": false` to supply a user-overridable default.
- Set `"locked": true` to enforce a value across Settings and project overrides.

<<<<<<< HEAD
Observe these constraints when selecting fields.
=======
Key constraints:
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).

## Limits

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop"],
    "webhookTasks": false,
    "browserCookieImport": false,
    "previewTunnel": false,
    "worktreeLayoutCommands": false,
    "providers": {
      "allowedDrivers": ["claudeAgent", "codex"],
      "instances": {
        "claudeAgent": {
          "locked": true,
          "environment": [{ "name": "CLAUDE_CODE_USE_BEDROCK", "value": "1" }]
        }
      }
    },
    "updates": { "mode": "auto", "feedUrl": "https://updates.example.com/t3code/" }
  }
}
```

### Permission modes

Set `maxRuntimeMode` to `approval-required`, `auto-accept-edits`, `auto`, or `full-access`. Lower any threads above the cap before running them.

The cap also prevents changing `binaryPath`, `launchArgs`, config home, and environment variables. Set required values under `providers.instances`, with absolute executable paths where users can change `PATH`. Omit `acpRegistry` from `allowedDrivers` to prevent arbitrary registry additions.

### Remote clients

Choose the permitted `clients` among `desktop`, `local-browser`, and `remote`. Keep `desktop` on desktop machines.

- To revoke remote access, omit `remote`. The server then binds to loopback, revokes paired sessions, and disables LAN and Tailscale Serve. Clear any existing Tailscale route and disable legacy LAN with `tess up --no-lan` before restarting.

### Other capabilities

- `webhookTasks: false`: Disables scheduled-task and workflow webhooks.
- `browserCookieImport: false`: Disables importing cookies from other browsers.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Disables `t3.json` `worktreeLayout` `create`/`remove` commands.
<<<<<<< HEAD
- Legacy `telemetry` and `connect` values still parse for compatibility. Tess has no upstream telemetry client or hosted tunnel. [Data and privacy](../fork/data-and-privacy.md)
=======
- `linkedEnvironments: false`: Disables [linked environments](remote-access.md), including existing links: T3 Code stops reading, waiting on, or interrupting threads through them and stops checking whether linked machines are reachable. Users can still unlink and revoke access. Policies that lock the older `linkedEnvironmentsEnabled` setting to `false` keep working and mean the same.
- `telemetry: false`: Disables product usage data and relay tracing for the server, desktop app, and server-opened browsers (does not control `app.t3.codes` or mobile).
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159

### Providers

- Set `providers.allowedDrivers` to the allowed driver IDs. The list includes `codex`, `claudeAgent`, `cursor`, `grok`, `opencode`, `antigravity`, `fx`, `kiro`, `pi`, `muse`, and `acpRegistry`.
- Set or lock launch options for each driver with `providers.instances`, such as Bedrock variables, `binaryPath`, and `launchArgs`. Locking `codex` or setting a mode cap disables ChatGPT-managed Codex. Locking `opencode` disables an external `serverUrl`.

### Updates

- Use `mode: "auto"` for Tess to manage updates or `mode: "off"` when updates are handled externally.
- `feedUrl` points to a custom mirror. Match the GitHub Releases layout: updater manifests such as `latest*.yml` and installers at root, and `t3-*` archives and `SHA256SUMS` under `v<version>/`.
- Set `allowNightly: false` to block the Nightly channel.

## What a policy does not cover

- Use each provider's own managed settings to restrict its CLI.
- Managed Windows desktop disables its built-in WSL environment. A server started inside WSL reads that distro's `/etc/t3code/policy.json`.
- Local administrators can replace policy or app files, and users can use other tools for loopback port forwarding. Use OS or MDM controls for binary integrity and network isolation.
