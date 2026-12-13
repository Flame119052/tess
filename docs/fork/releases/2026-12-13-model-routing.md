## Tess updates

- **Auto balance** New chats on web and desktop check the selected models and available quota before choosing a machine and again when you send.
- **Agent tasks** Tess checks the requested model beyond the short list. An agent can use another eligible account of the same provider when you leave the account open.
- **Devin** The model picker waits for late updates when a session starts with a short list. Each machine still needs its own access to the models you choose.
- **Provider settings** Restarting Tess keeps local provider commands, account settings and sign-ins when loading saved accounts.

## Choosing a machine

Update each machine that runs tasks. To balance new chats on web or desktop, open Settings → Environments → Load balancing. Choose a model in a new chat and leave the machine on Auto balance. For a chat with several models, one machine needs to offer them all. Tess keeps your draft if no eligible machine is ready.

If a machine is missing a model, check its account in Settings → Providers, refresh the provider and check Usage for limits. You can also choose a different model or a specific machine in the composer. Set a machine to Manual only to leave it out of automatic choices.

A provider update can improve model discovery. It cannot grant access to a model that a provider does not offer to that account. If a previous restart already cleared a local provider setting, set it again once on that machine.
