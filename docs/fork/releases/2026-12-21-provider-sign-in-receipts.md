## Tess updates

- **Provider sign-ins on other machines** After a sync, each provider links straight to its setup on that machine. Once you sign in there, the receipt says so instead of still telling you to sign in there.

## How the receipt reads now

A sync receipt is a record of the past: it can say a sign-in landed earlier without that account still being usable there. The receipt now checks the destination machine's own current provider state. When that exact provider is installed, turned on and signed in there now, the receipt says "Signed in there now". When the destination cannot confirm that — it is offline, the provider is not installed or not signed in there, or the check could not run — the receipt says "Synced earlier", which is all the receipt itself proves. Providers that are still installing, or still need a sign-in or a fix there, link to that provider's setup on that machine. A provider name that now belongs to a different provider on that machine links only to the machine's provider list, never into the other provider's account. Nothing starts a sign-in for you, copies credentials, or changes sharing settings.
