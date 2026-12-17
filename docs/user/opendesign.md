# OpenDesign

With [OpenDesign Go](https://go.open-design.ai/blog/use-opendesign-go-in-opencode/), your subscription includes an API key. Tess uses that key to run OpenDesign models through OpenCode. An OpenCode Go subscription is a different service.

1. On your home computer, install [OpenCode](https://opencode.ai) if you don't already have it.
2. In **Settings → Providers**, search for **OpenDesign**. Select the account on this computer, or add it if it's missing. Enter the key from your OpenDesign Go account in **API key** and enable the provider.
3. Start a thread and select an OpenDesign model. On mobile, connect to the same computer and select the model when you start a thread.

If the model list is unavailable, enter the exact **Model ID** from OpenDesign. To reload the list, turn the provider off and back on when its threads are idle.

## Use the same account on another computer

In **Settings → Providers**, check **Share this account** on the computer where you entered your OpenDesign Go key. Open **Settings → Environments → Provider sign-ins** and [choose that computer as the source](./remote-access.md#get-sign-ins-from-a-home-machine) for each trusted receiver. Saving or replacing the key starts a sync to those computers. Tess can create the receiving account automatically. If the account already exists there, check that it's enabled and allows sharing.

To check delivery, expand OpenDesign in **Providers** or **Usage** on the home computer. Choose **Sync sign-in** beside a destination account to retry just that account. Installing OpenCode and receiving the key can finish at different times. Turning sharing off stops future updates and leaves the existing sign-in in place.

Each OpenDesign account uses a separate Tess-managed OpenCode server. To stop sharing, turn off sign-in sharing. To remove copies already sent, use the account's removal action. To stop using the key everywhere, disable the account, clear the key and revoke it in OpenDesign.
