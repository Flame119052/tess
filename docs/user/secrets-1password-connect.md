# 1Password Connect on a remote server

A headless or [remote](./remote-access.md) Tess host can read 1Password secrets through a Connect server without desktop approval. Use an existing Connect deployment or choose a [service account](./secrets-1password-service-account.md). [Secrets](./secrets.md)

## Set it up

1. Create the Connect server and restrict its access token to vaults needed by Tess.
2. Put the Connect API and sync containers on a network the host can reach.
3. Install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`) on the Tess host.
4. Set `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` in the host's environment. Use HTTPS unless the connection is local or on a trusted private network. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset. For a background service, use [`service.env`](./background-service.md#configure-the-service-environment) and run `tess service restart`.
5. In **Settings → Secrets → Add provider**, enter an address such as `my.1password.com`. With Connect configured, `op` ignores the address. Use an `op://vault/item/field` reference in your credential settings.

## Verify

Check the Connect endpoint and run a read with a clean environment on the host.

```bash
curl -s "$OP_CONNECT_HOST/health"
env -i PATH="$PATH" HOME="$(mktemp -d)" OP_CONNECT_HOST="$OP_CONNECT_HOST" OP_CONNECT_TOKEN="$OP_CONNECT_TOKEN" \
  op read --no-newline "op://Automation/provider-token/credential" >/dev/null && echo "Secret read"
```

## Notes

- Agents inherit the environment and can read every vault allowed by the token. Restrict the token to the vaults you intend agents to use.
- Use the item ID for titles containing anything outside letters, digits, spaces, `.`, `_`, and `-`, such as a colon.
- Connect supports `op read`. `op vault list` is unavailable. Tess times out a secret read after 45 seconds.
