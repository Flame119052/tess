# 1Password Connect on a remote server

Use a Connect server you operate to resolve [secret references](./secrets.md) on a headless Tess host.

1. Create a Connect access token that can read the vaults this host needs.
2. Install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) on the host. Set `OP_CONNECT_HOST` and `OP_CONNECT_TOKEN` in the service environment. Leave `OP_SERVICE_ACCOUNT_TOKEN` unset. [Configure the service environment](./background-service.md#configure-the-service-environment)
3. In **Settings → Secrets → Add provider**, supply a sign-in address. The CLI uses the Connect endpoint from its environment.
4. Select the provider in a credential field, enter an `op://vault/item/field` reference, and use the check button.

Agents that inherit the server environment can use the token's vault permissions. Scope the token to the vaults you intend those agents to reach.
