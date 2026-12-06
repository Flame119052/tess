# 1Password service account on a remote server

Let a Tess VM, headless server, or [background service](./background-service.md) read secrets with `op` without desktop approval. [Secrets](./secrets.md) · [Self-hosted 1Password Connect](./secrets-1password-connect.md)

## Set it up

1. Under **1Password → Developer → Service Accounts**, create a service account with read access to the needed vaults and copy its one-time token. Personal, Private, and Employee vaults are unavailable to this account.
2. Install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) (`op`) on the host.
3. Set `OP_SERVICE_ACCOUNT_TOKEN` in the environment and leave `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` unset. For a background service, set it in [`service.env`](./background-service.md#configure-the-service-environment) and run `tess service restart`.
4. Use **Settings → Secrets → Add provider** and enter an address such as `my.1password.com`. With a token, `op` ignores the address. Set credential fields using `op://vault/item/field` references.

## Verify

Test that the service account can read the intended item on the host, with a clean environment.

```bash
env -i PATH="$PATH" HOME="$(mktemp -d)" OP_SERVICE_ACCOUNT_TOKEN="$OP_SERVICE_ACCOUNT_TOKEN" \
  op read --no-newline "op://Automation/provider-token/credential" >/dev/null && echo "Secret read"
```

## Notes

- Agents inherit the server's environment, so grant only vault access you intend to give them.
- For names containing anything other than letters, digits, spaces, `.`, `_`, or `-`, use the item ID.
- Tess stops waiting for a secret read after 45 seconds.
