## Tess updates

- **Faster startup** Tess checks for unfinished work using a smaller lookup. Background refreshes can wait until the app opens.
- **Provider accounts** Use the picker at the top of Settings → Providers to see one machine or all environments. Open an account to manage its sign-in.
- **Usage** Limits groups matching accounts across computers and shows the tightest allowance first. Expand an account for other reset times.
- **Qoder** Choose Qoder in Add provider. The model picker shows available credit rates, including off-peak rates. Look in Usage → Limits for a reported balance.
- **Agent selection** Agents can find models by name even when the provider uses a different identifier. A run waiting for a busy machine now says it is queued.

## Set up accounts on an existing installation

For multiple Codex or Claude accounts, choose **Connect a hub** under the provider in **Settings → Providers → Add provider**. Connect an existing CLIProxyAPI hub. Your local sign-ins stay in place. The hub's accounts appear under **External usage sources**, where **Add Codex account** signs in another one and **Remove** takes one off the hub.

Adding or enabling a provider turns on **Usage access** unless you turned it off for that account. To change this, open the provider in Settings. If an older account has no reading yet, check its access there or use **Allow usage access** in **Usage → Limits**.

For automatic sign-ins, update your other machines and open **Settings → Environments → Provider sign-ins**. Review your home and workers before you turn on sharing. Choosing **Off** on a worker stops new sign-ins and keeps existing accounts.
