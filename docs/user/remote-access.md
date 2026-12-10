# Remote access

Run agents on a host with your project files, then use Tess from your browser, phone, or another desktop. Keep the host running and awake.

<<<<<<< HEAD
Pair directly over a LAN, private network, Tailscale HTTPS, or an HTTPS endpoint you operate. The desktop app can also connect managed SSH hosts.
=======
## T3 Connect (recommended)

T3 Connect links your host to your other devices without router port-forwarding.

- **Desktop host**: Open **Settings → Sharing & access**, sign in, and turn on **T3 Connect** (note: closing the desktop app's last window stops its local server—use the [background service](./background-service.md) for unattended access).
- **CLI / headless host**: Run `t3 up` (or `t3 connect` / `t3 up --connect --lan --yes` for non-interactive scripts) and complete the printed sign-in link on any device. Check status with `t3 status [--json]`.
- **Other devices**: Sign in to the same T3 Connect account. Every environment on the account is added and connects by itself. To leave one out on a device, switch it off or remove it in **Settings → Environments**. A removed environment stays removed on that device until you add it again or sign out.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your T3 account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
t3 connect --for you@example.com
```

Save the code the command prints. You can close the terminal. Within 7 days, open your account menu → **T3 Connect** on a signed-in device. Check that the code matches before you approve the machine. The background service connects it automatically.

Run `t3 connect request status` to check progress or `t3 connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

### Approve new devices

By default, any device signed into your T3 Connect account can connect. Turn on **Require approval for new devices** in **Settings → Sharing & access** on the host so new devices must present a short code (valid 10 minutes) that you approve from an existing device or via `t3 auth connect-device approve <code>`. Revoke devices anytime in **Settings → Sharing & access** or `t3 auth connect-device revoke <code>`.

### More machines with T3 Chat

Free T3 Connect accounts can link up to **3 host machines** (phones and browsers don't count). Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat** to raise the limit to **10** (Pro) or **100** (Premier).
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5

## Pair over a LAN or private network

- On a desktop host, turn on **Settings → Sharing & access → Network access**. After Tess restarts, create a one-time link.
- For a background service, run `tess up --lan`. For a foreground server, use `tess serve --lan`. Then run `tess pair` for a QR code or URL. The launcher also recognizes the legacy `t3code://pair` scheme and opens it in the desktop client.
- Use an HTTPS endpoint such as Tailscale HTTPS for a browser client served over public HTTPS. To use plain HTTP on a private LAN, open the direct link in a local browser or pair in desktop or mobile. On Android, install a private CA certificate in system security settings if your server uses one.
- Regular use keeps a paired device signed in. Pair again after 30 days of inactivity.

### Reach one machine several ways

Set multiple routes in **Settings → Environments → Add route**, for example LAN, Tailscale, VPN, public HTTPS, or SSH. When network access is on, Tess learns LAN and Tailscale routes, uses a working route, and can return to one with higher priority. Reorder them to change preference.

Routes T3 Code finds for a machine you added through T3 Connect still sign in through T3 Connect, so they stop working if T3 Connect is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through T3 Connect. The button appears only when the machine runs a T3 Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of T3 Connect, or switching accounts, removes these routes from the device.

### Tailscale HTTPS

Put both devices on a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled. On Linux, set [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission).

<<<<<<< HEAD
- On desktop, turn on **Settings → Sharing & access → Tailscale HTTPS**.
- From a terminal, use `tess serve --tailscale-serve` or `tess pair --tailscale`. If 443 is in use, choose a port with `--tailscale-serve-port`. Remove the default route with `tailscale serve --https=443 --set-path=/ off`.
=======
- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**. In WSL-only mode, sign in to Tailscale on Windows and keep WSL localhost forwarding enabled.
- **CLI**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5

### Balance new threads across machines

With at least two machines connected on web or desktop, enable **Settings → Environments → Load balancing** on that client. New threads in shared projects can then choose a host automatically. Set **Prefer**, **Normal**, **Less often**, or **Manual only** per machine.

### Machines that are often offline

Tess learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

Choose **SSH** under **Settings → Environments → Add environment** and enter an SSH host such as `user@example.com` or an alias. For Linux and Apple Silicon macOS, Tess installs its runtime in `~/.t3/runtime`, starts or reuses a server, and manages port forwarding.

<<<<<<< HEAD
- Put the agent CLIs on a non-interactive login shell's `PATH`. To check, use `ssh user@example.com 'sh -lc "command -v claude codex"'`.
- For a macOS or Linux SSH host with 2FA or Duo, enable `ControlMaster` in `~/.ssh/config` and open an SSH session in a terminal first.
- Remove an unused SSH session under **Settings → Sharing & access** or with `tess auth session revoke <id>`.
=======
- Provider CLIs must be on a non-interactive login shell's `PATH` (check with `ssh user@example.com 'sh -lc "command -v claude codex"'`).
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or `t3 auth session revoke <id>`.
- If you open the T3 Code app on the host itself while a server started over SSH uses the host's default T3 home, the app stops that server and uses the home, and the SSH environment reconnects to the app's server. This interrupts work running on that server. A server from a newer T3 Code version is left running, and the app explains how to stop it.
>>>>>>> 001eb03d611d067bc8bd923d210f9f93ec5bb8e5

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

The receiving agent is limited by the link's access level and the originating thread's mode.

### Read a linked machine's threads

Open a linked thread or delegated task in the right panel to watch it live. The preview is read-only. Use **Connect to interact** to pair directly. A Full access link can do this in one click if you can manage access. Files, images, and HTML renders remain on the remote host until you connect.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

The thread continues there in a new worktree of the project with the same repository, and the copy here becomes read-only with a way to open it there. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch has commits this one lacks, the move is refused and nothing changes on either side. A thread whose folder is not a Git repository with at least one commit cannot move.

Update T3 Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

Use **Settings → Sharing & access** or `tess auth --help` to inspect and revoke pairing links and sessions.

- To limit permissions, pass `--scope <scope>` more than once to `tess pair`, `tess auth pairing create`, or `tess auth session issue`. For example, use `orchestration:read`, `filesystem:read`, `filesystem:write`, `source-control:write`, `terminal:operate`, or `relay:configure`. Create a new link and pair again to change scopes.
- Keep pairing URLs and codes out of logs and screenshots. They grant access like a password.

## Desktop app as a remote only

Disable **Settings → Environments → Local environment** to control other hosts without running a local server, WSL backend, or incoming connections. A separate local service using the same data directory can still provide local **Open in** actions.
