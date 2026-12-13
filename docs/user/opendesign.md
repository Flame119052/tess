# OpenDesign

With [OpenDesign Go](https://go.open-design.ai/blog/use-opendesign-go-in-opencode/), your subscription includes an API key. Tess uses that key to run OpenDesign models through OpenCode. An OpenCode Go subscription is a different service.

1. On your home computer, install [OpenCode](https://opencode.ai) if you don't already have it.
2. In **Settings → Providers**, search for **OpenDesign**. Select the account on this computer, or add it if it's missing. Enter the key from your OpenDesign Go account in **API key** and enable the provider.
3. Start a thread and select an OpenDesign model. On mobile, connect to the same computer and select the model when you start a thread.

If the model list is unavailable, enter the exact **Model ID** from OpenDesign. To reload the list, turn the provider off and back on when its threads are idle.

## Use the same account on another computer

On your home computer, allow [sign-in sharing](./remote-access.md) for the destination in **Settings → Environments**. Make sure both computers have the same OpenDesign account enabled for sharing. In **Providers** or **Usage**, expand OpenDesign and choose **Sync sign-in** for the destination account. Installation and sign-in can finish at different times. If no computer confirms delivery, check that the home computer still has a saved key and that the link allows sharing.

Each OpenDesign account uses a separate Tess-managed OpenCode server. To stop sharing, turn off sign-in sharing. To remove copies already sent, use the account's removal action. To stop using the key everywhere, disable the account, clear the key and revoke it in OpenDesign.
