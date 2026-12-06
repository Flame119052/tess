# FAQ

## Where does the agent run?

It runs on the environment you select for the thread. That computer needs access to your files and a working provider login. Use a worktree when two threads need to edit a Git project independently. [Working with threads](./thread-sidebar.md)

## Which account pays for my agent?

The account or API key you configure for the provider instance pays for its work. Tess can run more than one instance of supported providers when you want separate logins. [Provider setup](./install.md#providers)

## What if a provider is missing?

In **Settings → Providers**, select the host you want and check whether the provider is enabled and authenticated. Set **Binary path** if its executable is outside the server's PATH. [Provider check timeouts](./install.md#provider-check-timeouts)

## Where do my prompts and threads go?

Tess saves thread history on the host. Coding agents send the requests they need to their respective providers, and paired clients can read the threads they are authorized to access. [Data and privacy](../fork/data-and-privacy.md)

## Can I use Tess from another device?

Keep the host awake and pair over a reachable network. The desktop app can also connect over SSH. [Remote access](./remote-access.md)

## Can I dictate a message?

Set a transcription destination in **Settings → Voice** and use the microphone in the composer. [Voice input](./voice-input.md)

## Can I redistribute Tess?

The source is available under the [MIT License](../../LICENSE). See the [upstream trademark policy](../../TRADEMARK.md) for the rules on naming and branding a fork.
