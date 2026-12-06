# Secrets

Use a secret reference for settings that need credentials. You can also provide a value privately when an agent opens a secret request.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) on the host. In **Settings → Secrets → Add provider**, enter a display name and the account shorthand, sign-in address, or ID. For a headless host, use a [service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md).

In a credential field, select the provider and enter a reference such as `op://vault/item/field`. Use the check button to test the reference. Tess resolves it when needed. Removing a provider clears the fields that depend on it in Tess.

## When an agent asks for a secret

Enter the value in the secret request card. The card keeps the value out of the conversation text.
