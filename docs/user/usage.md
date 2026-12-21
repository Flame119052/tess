# Usage and limits

Open Usage to compare tokens, cache hits, estimated API costs, and subscription quota windows across connected hosts.

- Use **Usage** in the sidebar or on mobile. On web or desktop, `mod+u` works when the terminal is not focused.
- Within Usage on web or desktop, press `C` for Cost, `T` for Tokens, `L` for Limits, or `mod+Shift+1/2/3/4` for 24 hours, 7 days, 30 days, or 90 days. `Esc` goes back.

## Understand your usage

**Cost** and **Tokens** combine usage from the environments you select. **Limits** checks account allowances separately, so you can check a reset without waiting for the history scan. When you return to a time range, Tess can show the last reading while checking for changes. Use **Refresh** for a fresh scan.

Dollar figures estimate equivalent API costs. Your subscription invoice can differ. **Premium** shows the Fast or Ultrafast surcharge. **Other** includes unsplit provider-reported costs. Provider credits appear separately.

- **Usage access** lets Tess read the agent's local usage history and request supported account limits. Adding or enabling a provider in Settings turns this on unless you already declined. To change it for an account, open **Settings → Providers → Usage access** on web or desktop. If an older account has no answer yet, choose **Review usage access** in Usage. Turning access off also disables Grok Build, OpenCode Go, Antigravity and Qoder limit checks, Claude reset credits and matching Claude limits to your account.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `MINIMAX_DATA_DIR` or `MAVIS_DATA_DIR`, `MINIMAX_PROFILE`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Subscription plans

The **Subscription plans** section on the Usage page compares a plan's monthly fee with the per-token value of the usage it covers for a selected calendar month. Enter a plan's monthly fee to enable it: matching usage alone never assumes you have a subscription. Nexus Pro's published $8/month is offered as a suggestion you can apply or replace. MiniMax Code fees are manual.

Each plan shows known, partial, or unknown cost. Partial means some usage has no price, so the value shown is the known part only. Unknown means none of it is priced — for example Nexus Auto (`nexus-fireworks/auto`), which has no direct price and no guaranteed underlying model until you set a price for it under **Custom model prices**. A plan's fee and usage are counted once, however many machines the usage came from. Fees are stored in this browser.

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

## Use Qoder

Enable Qoder in **Settings → Providers**. If you use [a home machine](./remote-access.md#get-sign-ins-from-a-home-machine), enter a Qoder personal access token on the home and turn on **Share access token**. Tess can install the Qoder CLI on linked workers with npm and sync that token.

For a local sign-in, install the [Qoder CLI](https://docs.qoder.com/cli/installation) on the computer that will run the thread and run [`qodercli login`](https://docs.qoder.com/cli/authentication). The desktop launcher alone may not include the CLI. A CLI login stays on that computer.

Allow usage access to see plan, add-on or organization credits when Qoder reports them. The model picker shows the credit multiplier and regular or off-peak hours when available. An **≈** marks a published estimate. Check [Qoder's off-peak terms](https://docs.qoder.com/events/offpeakrate) for eligibility.

Tess records token counts and reported credits for new Tess turns with usage access enabled. Older Qoder transcripts aren't imported. Missing credit reports leave gaps. A multiplier describes relative consumption. Tess never converts it to dollars or uses it to guess the remaining balance. See [Qoder's usage guide](https://docs.qoder.com/cli/sdk/cost-usage).

## Subscription limits

Open **Usage → Limits** for provider quotas across environments and configured hubs. When the provider identifies the same account and workspace on several machines, Tess groups the readings and keeps the latest figures for each window. Different organizations, or accounts that Tess cannot match safely, can appear separately. Matching balances alone never combine two accounts.

For Qoder personal credits, Tess can also recognize copies of the same personal access token when the account ID is missing. Organization and dedicated allowances stay separate.

On web and desktop, **Settings → Usage limits** opens this view directly. Use **Back to settings** to return to the page you were editing.

Each provider shows its plan limits and when they reset. Choose **Hide this limit** to simplify the view. Open **Show all limits** and choose **Show this limit** to bring it back. Hiding a limit does not change when Tess waits for the plan to reset. A **Last reported** reading predates a reset. Refresh to check the current allowance.

Open **Provider setup** to see which machines still need attention. **Retry** checks a failed reading. **Sync sign-in** asks for the selected account on that machine. To change where it gets sign-ins, open [Provider sign-ins](./remote-access.md#get-sign-ins-from-a-home-machine).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. Matching across environments depends on the account details available to Tess.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- On iOS or Android, add the **Subscription usage** widget for Codex and Claude quotas.

## Connect a CLIProxyAPI hub

For a new Codex or Claude connection, choose **Connect a hub** under that provider in **Settings → Providers → Add provider**. If your threads already use a hub and you only need its readings, choose **Add hub** under **Settings → Providers → External usage sources**. Enter the hub URL and management key for the selected environment. **Usage → Limits** shows its Codex, Claude, and Grok accounts and can offer **Use reset** for Codex. Set the same URL on the provider so a thread can show the hub's limits.

Under **External usage sources**, each hub lists the accounts it pools with their plan and remaining allowance. The hub, not Tess, picks which account serves each request, so a thread cannot be pinned to one of them.

- **Add Codex account** starts the hub's own ChatGPT sign-in. Sign in with the account to add. If the browser is on another computer and ends on a page that doesn't load, paste that page's address into the dialog. Add Claude accounts in the hub's own panel.
- **Remove** deletes that sign-in from the hub, for every app that uses it. Sign in again to add it back.

## Connect an HTTP quota source

Use **Add HTTP source** under **Settings → Providers → External usage sources** and supply a GET endpoint and optional bearer token. The endpoint returns a versioned payload like this.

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
