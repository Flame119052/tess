# Managed policy

Administrators can set machine-wide defaults and limits. The server reads the policy at startup and applies it to connected clients.

Write a JSON file, run `tess policy check policy.json`, and deploy it through one source. Restart Tess and run `tess policy show` as the server user to confirm it loaded. Keep secrets out of policy files because local users can read them. Tess refuses startup when policies conflict or fail validation.

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "settings": {
    "enableAgentBrowserAccess": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop", "local-browser"]
  }
}
```

## Where the policy goes

| OS          | Native policy                                                                     | Policy file (admin-writable only)                 |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| **macOS**   | Device configuration profile for `com.t3tools.t3code`                             | `/Library/Application Support/T3Code/policy.json` |
| **Windows** | GPO template or `Policy` (`REG_SZ`) under `HKLM\SOFTWARE\Policies\T3Tools\T3Code` | `C:\Program Files\T3Code\policy.json`             |
| **Linux**   | —                                                                                 | `/etc/t3code/policy.json`                         |

Run `tess policy templates <dir>` for native templates. The existing identifiers in the table are used for policy compatibility.

## Settings

Run `tess policy settings` to see manageable fields. A setting with `locked: false` provides a default. A locked value also overrides project settings.

## Limits

### Permission modes

Set `limits.maxRuntimeMode` to `approval-required`, `auto-accept-edits`, `auto`, or `full-access`. Threads must use a mode at or below the cap to run. Setting the cap also locks provider launch settings. Set required executable paths and environment overrides with `limits.providers.instances`. Use `limits.providers.allowedDrivers` to limit the providers users can enable.

### Remote clients

Use `limits.clients` to allow `desktop`, `local-browser`, or `remote`. When you omit `remote`, the server binds locally and revokes paired clients. Disable existing LAN and Tailscale exposure before deploying the policy.

### Other capabilities

Set `webhookTasks`, `browserCookieImport`, `previewTunnel`, or `worktreeLayoutCommands` to false under `limits` to disable the corresponding feature. Older `connect` and `telemetry` keys can still appear in policy files. [Data and privacy](../fork/data-and-privacy.md)

### Updates

Use `limits.updates.mode` to choose `auto` or `off`. A `feedUrl` can point to a mirror that follows the release asset layout. `allowNightly: false` blocks the Nightly channel.
