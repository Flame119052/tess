# Usage and limits

Open **Usage** in the sidebar. Choose one or more environments to see reported tokens and estimated API cost. The estimate uses API-equivalent pricing, so refer to your provider for what it billed.

Set prices for unlisted models and group aliases under **Usage → Model prices**. For retention, set `usageHistoryRetentionDays` in the host's `userdata/settings.json`. The default is 92 days.

## Subscription limits

Open **Usage → Limits** to inspect available quota windows. Tess combines readings from connected environments and deduplicates recognized accounts. To see the current instance from chat, run `/usage-limits` or turn on **Settings → Appearance → Thread details → Usage limits**. The windows shown depend on the provider and the kind of login.

## Connect a CLIProxyAPI hub

Under **Settings → Providers → Usage providers**, choose **Add hub** on the desired environment. Enter its URL and management key. Point the provider instance at the same hub if you want its threads to show those limits.

## Connect an HTTP quota source

Choose **Add HTTP source** and enter a GET endpoint and any required bearer token. Return a versioned payload with account windows.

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

Use `providerInstanceId` to show an account's windows on that instance's thread details card. Window kinds are `session`, `weekly`, `monthly`, and `other`.
