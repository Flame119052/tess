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

- On desktop, turn on **Settings → Sharing & access → Tailscale HTTPS**.
- From a terminal, use `tess serve --tailscale-serve` or `tess pair --tailscale`. If 443 is in use, choose a port with `--tailscale-serve-port`. Remove the default route with `tailscale serve --https=443 --set-path=/ off`.

### Balance new threads across machines

With at least two machines connected on web or desktop, enable **Settings → Environments → Load balancing** on that client. New threads in shared projects can then choose a host automatically. Set **Prefer**, **Normal**, **Less often**, or **Manual only** per machine.

## Desktop-managed SSH

Choose **SSH** under **Settings → Environments → Add environment** and enter an SSH host such as `user@example.com` or an alias. For Linux and Apple Silicon macOS, Tess installs its runtime in `~/.t3/runtime`, starts or reuses a server, and manages port forwarding.

- Put the agent CLIs on a non-interactive login shell's `PATH`. To check, use `ssh user@example.com 'sh -lc "command -v claude codex"'`.
- For a macOS or Linux SSH host with 2FA or Duo, enable `ControlMaster` in `~/.ssh/config` and open an SSH session in a terminal first.
- Remove an unused SSH session under **Settings → Sharing & access** or with `tess auth session revoke <id>`.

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

From an idle thread, choose **Continue on another machine** in the thread menu or command palette. The thread menu opens with a long press on mobile. Pick a linked machine that supports thread moves. Choose **Add project and move** if the destination still needs a clone.

You can also ask an agent to move its thread. The agent opens a card where you can pick a machine and confirm or decline. The card can set up a link to a machine your app already connects to. If you confirm during a turn, the move begins after the turn ends. Sending another message before then cancels the move.

The thread continues in a new worktree with its recent conversation, unpushed commits, edits, and new Git-visible files. Ignored files such as `.env` stay on the source machine. After the destination confirms the move, the original thread becomes read-only and links to the new thread. If Tess cannot confirm the move after retrying, you can continue in the original thread. Check the destination for a copy before retrying.

- The source needs a Git checkout with at least one commit. Git LFS files, a diverged destination branch, and moves larger than 50 MB are refused.
- Commit and push changes inside submodules before moving. Tess checks out submodules from their remotes using the destination's worktree submodule setting. A destination set to **Skip** refuses uncommitted changes that need a submodule checkout. Run `git submodule init -- <path>` in the new worktree if you need to run Git submodule commands there.
- A move over a limited link carries that link's access restrictions. If your app is already connected to the destination, it can adopt the thread there. You can also open the destination thread and choose **Make it a normal thread**.

## Manage or revoke access

Use **Settings → Sharing & access** or `tess auth --help` to inspect and revoke pairing links and sessions.

- To limit permissions, pass `--scope <scope>` more than once to `tess pair`, `tess auth pairing create`, or `tess auth session issue`. For example, use `orchestration:read`, `filesystem:read`, `filesystem:write`, `source-control:write`, `terminal:operate`, or `relay:configure`. Create a new link and pair again to change scopes.
- Keep pairing URLs and codes out of logs and screenshots. They grant access like a password.

## Desktop app as a remote only

Disable **Settings → Environments → Local environment** to control other hosts without running a local server, WSL backend, or incoming connections. A separate local service using the same data directory can still provide local **Open in** actions.
