# Usage and limits

Open Usage to compare tokens, cache hits, estimated API costs, and subscription quota windows across connected hosts.

- Use **Usage** in the sidebar or on mobile. On web or desktop, `mod+u` works when the terminal is not focused.
- Within Usage on web or desktop, press `C` for Cost, `T` for Tokens, `L` for Limits, or `mod+Shift+1/2/3/4` for 24 hours, 7 days, 30 days, or 90 days. `Esc` goes back.

## Understand your usage

Tess combines history from selected hosts for Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, Muse Code, and Cursor. Costs use API-equivalent rates. **Premium** shows the Fast or Ultrafast surcharge, and **Other** holds costs the provider did not itemize.

- A host retains scanned history for 92 days by default, even after Claude clears files after 30 days. Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` to a number such as `365` or to `"unlimited"`. Views show up to 90 days.
- Use absolute or `~/` paths for `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and Muse's `XDG_DATA_HOME`. Set `T3CODE_HOST_ID` to keep a container's host identity stable.
- Tess omits text generation (titles, commits, PR text, and review guides) from Codex or Claude Code 2.0.63 and later. Grok turns need a saved completion record.

## Custom model prices and filtering

- In **Usage → Model prices**, pick a host or choose **Set price** on an unpriced model. Prices are USD per million input, output, and cache tokens. With **Map to**, group a preview or alias model under its main ID.
- Set `usageModelFilter` in `<t3-home>/userdata/settings.json` to include or exclude models before **Map to** takes effect.

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

Open **Usage → Limits** for provider quotas across environments and configured hubs. Tess counts a recognized account once even when signed in on several hosts.

- Use `/usage-limits` to see the current model's snapshot without starting a turn. On web or desktop you can also enable **Settings → Appearance → Thread details → Usage limits**.
- Select an account segment or row and use **Use reset** when Codex or Claude offers banked reset credits. Claude's macOS Keychain logins do not support resets.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Cursor**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Grok**: Reports billing-period quotas for `grok login` (not `XAI_API_KEY`).
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- On iOS or Android, add the **Subscription usage** widget for Codex and Claude quotas.

## Connect a CLIProxyAPI hub

Choose **Add hub** under **Settings → Providers → Usage providers**, then enter its URL and management key for the selected environment. **Usage → Limits** pools its Codex, Claude, and Grok accounts and can offer **Use reset** for Codex. Set the same URL on the provider so a thread can show the hub's limits.

## Connect an HTTP quota source

Use **Add HTTP source** under **Settings → Providers → Usage providers** and supply a GET endpoint and optional bearer token. The endpoint returns a versioned payload like this.

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

Choose `session`, `weekly`, `monthly`, or `other` for `kind`. With `providerInstanceId`, its windows also appear in that instance's thread details.
