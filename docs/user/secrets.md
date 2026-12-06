# Secrets

Use 1Password references in credential settings. Agents can also ask for a one-time secret in a private card.

**Settings → Secrets** is in preview and may be absent on some builds. Thread secret cards are available separately.

## Connect 1Password

Install and sign in to the [1Password CLI](https://developer.1password.com/docs/cli/) (`op`) on the Tess host. For a headless or remote host, configure a [service account](./secrets-1password-service-account.md) or [1Password Connect](./secrets-1password-connect.md) to avoid desktop approval prompts.

1. Choose **Add provider** under **Settings → Secrets** on the environment.
2. Enter a name and the account shorthand, sign-in address without `https://`, or ID from `op account list`.

## Use secret references

For provider environment values, source control and device tokens, or usage keys, choose **Value** for a literal or select your 1Password provider and enter an `op://vault/item/field` reference.

- Use the check button to test the reference.
- Tess resolves a reference when it uses the secret, such as at provider startup. If the store is locked, unlock it on the host and select **Refresh** under **Settings → Providers**.
- Removing a secret provider clears fields that refer to it and keeps items in 1Password.

## When an agent asks for a secret

The `request_secret` tool opens a private card on desktop, web, or mobile.

- Enter the value or, if configured and allowed, a 1Password reference. Select **Save securely** or **Decline**.
- Values stay out of conversation history. Tess can pass a value directly to a tool without showing it to the agent. For a shell command, the card indicates when the value is available from a private temporary file for about 24 hours.
