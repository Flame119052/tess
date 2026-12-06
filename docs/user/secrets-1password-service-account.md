# 1Password service account on a remote server

Use a 1Password service account to resolve [secret references](./secrets.md) without desktop approval prompts.

1. Create a service account in 1Password with read access to the needed vaults. Install the [1Password CLI](https://developer.1password.com/docs/cli/get-started/) on the Tess host.
2. Set `OP_SERVICE_ACCOUNT_TOKEN` in the server environment and restart. Leave the Connect variables unset. [Configure the service environment](./background-service.md#configure-the-service-environment)
3. Add a provider under **Settings → Secrets**. Enter a sign-in address to complete the form. The CLI uses the service account token from the environment.
4. Select the provider in a credential field, enter an `op://vault/item/field` reference, and use the check button.

Agents that inherit the server environment can read vaults that the service account can access. Grant only the vaults you intend those agents to reach.
