## Tess updates

- **One home for sign-ins** Open Environments → Provider sign-ins to share supported accounts with all your workers. You can choose backup homes too. Both options start off.
- **Providers** Pick the machine once at the top. Use the switch to turn off a provider or open More actions to remove an account you added.
- **Setup and repair** Tess installs supported tools and tells you which provider needs help on which computer. Select a failed provider to open its settings there.
- **Usage** Each account shows its tightest current limit. Expand the account for other reset times or open Provider setup for sign-in and connection details.

## How to use the new controls

Update Tess on your machines first. In web or desktop Settings, open Environments → Provider sign-ins and choose a home. In the home dialog, choose Provider sign-ins → Send sign-ins to every worker and save. Each worker needs a Full access link from the home. This includes workers you link later.

For backups, put your main home first and enable Use the other homes as backups. Link each backup to the homes ahead of it so it can check whether they are reachable. After at least 15 minutes without contact, a backup can step in for a matching, verified account. The main home takes over again when available.

Use a Qoder personal access token to share from the main home. Qoder CLI logins stay local and Qoder sign-ins cannot use a backup. Automatic installation uses npm for Qoder and uv for Mistral Vibe. Some providers still require you to sign in on each machine.

Choose Off on a worker to keep it independent, or turn off Receive sign-in for one account. Existing sign-ins remain. To remove unchanged copies you sent, open More actions on the home and choose Remove copies from linked machines.
