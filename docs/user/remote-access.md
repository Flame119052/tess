# Remote access

Run agents on a host with your project files, then use Tess from your browser, phone, or another desktop. Keep the host running and awake.

Pair directly over a LAN, private network, Tailscale HTTPS, or an HTTPS endpoint you operate. The desktop app can also connect managed SSH hosts.

## Pair over a LAN or private network

- On a desktop host, turn on **Settings → Sharing & access → Network access**. After Tess restarts, create a one-time link.
- For a background service, run `tess up --lan`. For a foreground server, use `tess serve --lan`. Then run `tess pair` for a QR code or URL. The launcher also recognizes the legacy `t3code://pair` scheme and opens it in the desktop client.
- Use an HTTPS endpoint such as Tailscale HTTPS for a browser client served over public HTTPS. To use plain HTTP on a private LAN, open the direct link in a local browser or pair in desktop or mobile. On Android, install a private CA certificate in system security settings if your server uses one.
- Regular use keeps a paired device signed in. Pair again after 30 days of inactivity.

### Reach one machine several ways

Set multiple routes in **Settings → Environments → Add route**, for example LAN, Tailscale, VPN, public HTTPS, or SSH. When network access is on, Tess learns LAN and Tailscale routes, uses a working route, and can return to one with higher priority. Reorder them to change preference.

### Tailscale HTTPS

Put both devices on a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled. On Linux, set [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `tess serve --tailscale-serve` or `tess pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

In Settings, open **Environments** under **Connections**. On web and desktop, **Load balancing** appears when you have at least two machines. Set **Prefer**, **Normal**, **Less often**, or **Manual only** for each machine. The preferences guide new threads in shared projects and work your agents start. A machine reachable only through an agent link can still take delegated work.

With **Auto balance** selected in the composer, Tess checks which machines can run your model before comparing their load. For a chat with several models, all of them need to be available on the same machine. Before sending, Tess refreshes the chosen accounts on the destination, including their limits and any project-specific model lists. An automatic move keeps the model you saw in the composer. If Tess can’t confirm the selection, your draft stays open. Check sign-ins in **Settings → Providers** and limits in **Usage**, or choose a model or machine in the composer.

If a machine can’t confirm which model Pi or fx would use by default, select a model by name or update Tess on that machine. If the account check times out, try sending again once the machine reconnects.

To limit how many helpers run on a machine, open **Settings → Maintenance → Background activity**. Turn on **Queue new work when this machine is busy** and set **Most helpers at once**. Set it to zero to remove the limit. Your own messages and replies bypass the helper limit. A provider can still refuse work if it needs a sign-in or has run out of quota.

### Machines that are often offline

Tess learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

Choose **SSH** under **Settings → Environments → Add environment** and enter an SSH host such as `user@example.com` or an alias. For Linux and Apple Silicon macOS, Tess installs its runtime in `~/.t3/runtime`, starts or reuses a server, and manages port forwarding.

- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `tess auth session revoke <id>`.
- If you open the Tess app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer Tess version is left running, and the app explains how to stop it.

## Browser on a remote environment

The host owns browser tabs so the thread and its agent see the same tabs from different clients.

- Web and mobile stream the host's tabs. Desktop can load a tab locally for a remote environment and forward `localhost` requests to the host, keeping the element picker and annotations local.
- Use **Servers** in the thread or **Forwarded ports** in the command palette to forward a host port to your local `localhost`.
- On mobile, select **Open on this device** on a streamed `localhost` tab or hold a `localhost` link in the thread to use native touch scrolling.
- Disable **Settings → Sharing & access → Preview tunnel** on the host to turn off forwarding and **Open on this device**. Streamed tabs still work.
- Select **Take control** to type in or drive an agent's tab, then release control to let it continue.

### Browser host setup

The first server browser tab downloads about 120 MB of headless Chromium, also used to preview [HTML renders](./html-renders.md). On Ubuntu 23.10 or later, or in a minimal Linux container, prepare the host once as needed.

```sh
sudo tess browser setup
```

Setup installs the AppArmor profile and needed libraries and fonts. Run the server as an unprivileged user so Chrome can use its sandbox. If the host cannot support sandboxing, `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment disables the Chromium sandbox after restart.

## Link another environment

Link two Tess hosts to let agents on one start, message, delegate to, or manage threads on the other.

1. Turn on **Settings → Labs → Linked environments** on both hosts. On a headless server set `"linkedEnvironmentsEnabled": true` in `userdata/settings.json`.
2. On the source host, choose **Settings → Environments → Linked environments → Link**, drag between hosts on the map, or run `tess environment link <address> --pairing-code <code> --access <mode>`. Use **Link several…** or `--from <file>` for a batch.
3. Enable the link back option if you want a link in both directions. Links do not chain, and they expire after 30 idle days. Revoke a link under **Settings → Sharing & access** or forget it in the linked environments list.

To keep approved links active between jobs, turn on **Settings → Labs → Keep links active** on the sending machine. This is off by default. During the last week before expiry, Tess checks whether the receiving machine will renew the link. Both machines must be reachable before expiry. Turning this off lets unused links expire again. Expired or revoked links need a new pairing.

The receiving agent is limited by the link's access level and the originating thread's mode.

### Choose home machines and share sign-ins

In **Settings → Environments → Home machines**, choose the computers you work from. They appear together in **Home**, with the machines they send work to below. Homes can link to one another in both directions. Workers receive links without needing a link back. Choosing homes leaves existing links in place. Forget any old links you no longer want. Clearing the home list lets any machine start new links again.

**App** shows whether this client can reach a machine. **Agents** shows whether other machines can work with it. If you can see a machine only through a link, use **Connect** or **Add** to pair it with this app. Use **All routes** to inspect individual connections. An unavailable route can coexist with a working connection over another route.

**Tess machines** shows which computers can host Tess. A worker with a one-way link can still receive jobs and sign-ins when it says **Hosting unavailable**. Select **Check links** to see which way the link runs. You can leave it one-way if the worker only receives work.

### Get sign-ins from a home machine

Choose the computer you normally sign in on as a home. Each receiving computer can follow one home, even if you use several. Choosing homes alone leaves sign-in sharing off.

1. Update both machines. On web or desktop, open **Settings → Environments → Provider sign-ins**. Use **Choose home** or **Edit homes**, select the signed-in computer and save. If you see **Apply homes**, use it to put the same home list on both computers.
2. On the receiving computer's row, choose the home from the menu. Check the two names and choose **Save & sync**. If you already selected the home, **Allow & sync** can enable sending from that home.
3. Look for the delivery result next to the receiving computer. **Sync now** repeats the transfer just to that computer. For a single account, use **Sync sign-in** in **Providers** or **Usage**. If there are no accounts to share, enable the provider on the home computer, sign in and check **Share this account**. To pause automatic changes for one account, open that account on the receiving machine in **Providers** and turn off **Receive sign-in**. Other accounts continue to sync. Some providers require a local sign-in.

**Connect** pairs a machine with this app. **Enable** restores a disabled connection. **Reconnect** retries an unavailable one. Sending sign-ins requires a Full access link from the home to the receiving computer. The receiver needs no link back. If you have to replace a link, check the new address and review its permissions before sharing again.

To stop receiving sign-ins, select **Off** on that computer and confirm **Turn off**. Accounts already on the computer stay signed in. If the previous home was offline, check **Link permissions** on it when it reconnects. You can also review individual sending permissions there for older setups.

Settings sharing works separately. Changes to thread resuming, settling and snoozing, worktree defaults, source control writing style and compatible text generation choices go to connected machines that allow settings changes. An offline machine can miss an edit. Paths, machine access and provider-specific configuration stay local.

Tess checks for missing provider tools and installs supported ones in the background. An installed tool can still require a separate login. For a [Muse subscription](./providers-muse.md), run `muse login` on the receiving machine and approve the code in your browser. Then refresh the provider on that machine.

Open **Settings → Providers** to search across computers. Expand a provider to see which account needs attention. In **Usage**, **Retry** checks that account again. **Sync sign-in** requests just that account on the computer named in the row. Saving or replacing a supported provider key on a home computer starts a sync to the machines you selected. For [OpenDesign Go](./opendesign.md), use the API key that came with your subscription.

Turn off **Share this account** in a provider’s settings to stop future sharing of that account. To also remove unchanged copies sent from this machine, choose **Remove from other machines** while those machines are reachable. Local changes to the sign-in are kept.

### Connect a sandbox

Install the Instabox command-line tool and sign in on the primary machine. Open **Settings → Environments → Sandboxes**. For a running box, choose **Connect to Tess**. For a new box, review the cost and select **Set up Tess on this sandbox** if you want a connection. Choose what agents on this computer may do in the sandbox (Full access by default), and turn on **Share my provider logins with this sandbox** only if you trust the sandbox and want your saved provider sign-ins available there; sharing requires Full access. If setup stops, refresh the list and retry **Connect to Tess** on the same box. This uses the existing box at no additional purchase cost. If creation itself is unconfirmed, check the list before changing the name. A different name starts a new purchase.

If Instabox paused the box for inactivity, run `instabox wake <box-id>` on the machine where you signed in to Instabox. Refresh **Sandboxes** after it wakes. A box you paused yourself stays paused until you resume it in Instabox.

Setup starts Tess at a public HTTPS address protected by Tess sign-in and lets this computer send work using the access you chose. Provider sign-in sharing stays off unless you explicitly turn it on (it requires Full access). On an existing connection, **Share logins & enable delegation** switches the link to Full access and turns sharing on in one click. Wait for **Connected here** before sending work.

Save your work elsewhere before removing a box. Check the account and box ID and enter its exact name to confirm deletion. If you delete a managed box through Instabox, Tess checks the inventory in the background. After two misses, it asks Instabox to confirm the box ID is gone and checks that jobs have finished before retiring that exact link. If Tess cannot confirm deletion, verify the box on the same Instabox account, refresh the list and use **Retire connection**. Threads and other linked environments stay in place.

### Read a linked machine's threads

Open a linked thread or delegated task in the right panel to watch it live. The preview is read-only. Use **Connect to interact** to pair directly. A Full access link can do this in one click if you can manage access. Files, images, and HTML renders remain on the remote host until you connect.

### Stop work on a linked machine

**Stop pending** means the other machine has yet to confirm it stopped the work. If the machine is offline, reconnect it and check the task before starting a replacement.

After a worker returns code, Tess checks that the result matches the one you received. An older receipt cannot clear a newer result. If the delivered changes were uncommitted, the worker keeps the checkout and branch as a backup. Edits made after delivery stay on the worker.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. A thread whose folder is not a Git repository with at least one commit cannot move.

Update Tess on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Use **Settings → Sharing & access** or `tess auth --help` to inspect and revoke pairing links and sessions.

- To limit permissions, pass `--scope <scope>` more than once to `tess pair`, `tess auth pairing create`, or `tess auth session issue`. For example, use `orchestration:read`, `filesystem:read`, `filesystem:write`, `source-control:write`, `terminal:operate`, or `relay:configure`. Create a new link and pair again to change scopes.
- Keep pairing URLs and codes out of logs and screenshots. They grant access like a password.

## Desktop app as a remote only

Disable **Settings → Environments → Local environment** to control other hosts without running a local server, WSL backend, or incoming connections. A separate local service using the same data directory can still provide local **Open in** actions.
