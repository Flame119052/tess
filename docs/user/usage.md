# Usage and limits

Open Usage to compare tokens, cache hits, estimated API costs, and subscription quota windows across connected hosts.

- Use **Usage** in the sidebar or on mobile. On web or desktop, `mod+u` works when the terminal is not focused.
- Within Usage on web or desktop, press `C` for Cost, `T` for Tokens, `L` for Limits, or `mod+Shift+1/2/3/4` for 24 hours, 7 days, 30 days, or 90 days. `Esc` goes back.

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

<<<<<<< HEAD
- **Usage access**: Tess reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build and OpenCode Go limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
=======
- **Usage access**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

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

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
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
