# Remote access

Drive T3 Code from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

This fork has no hosted account or tunnel service. Use direct pairing on a LAN or private network, Tailscale HTTPS, desktop-managed SSH, or a public HTTPS endpoint you operate yourself.

## Pair over a LAN or private network

- **Desktop host**: Enable **Settings → Sharing & access → Network access** (this restarts the desktop app) and create a one-time pairing link.
- **CLI host**: Run `tess up --lan` for a background service or `tess serve --lan` in the foreground, then run `tess pair` to generate a QR code or pairing URL. A `t3code://pair` link opens directly in the desktop app.
- **Hosted web app**: A browser on the public hosted web app needs an HTTPS endpoint such as Tailscale HTTPS. For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must pair again.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL, or SSH). T3 Code learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. Reorder or add routes in **Settings → Environments** (**Add route**).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled. On Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission).

- **Desktop**: Enable **Settings → Sharing & access → Tailscale HTTPS**.
- **CLI**: Run `tess serve --tailscale-serve` or `tess pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove the Tailscale Serve route with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with two or more connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (for example `user@example.com`). T3 Code downloads its runtime to `~/.t3/runtime` on the Linux or Apple Silicon macOS host, starts or reuses a server, and manages port forwarding automatically.

- Provider CLIs must be on a non-interactive login shell's `PATH`; check with `ssh user@example.com 'sh -lc "command -v claude codex"'`.
- For 2FA/Duo hosts on macOS/Linux, enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- Revoke unused SSH sessions in **Settings → Sharing & access** or with `tess auth session revoke <id>`.

## Browser on a remote environment

Browser tabs belong to the host environment so you and your agents share them from any device.

- Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the preview tunnel, so the element picker and annotations work locally.
- Forward a remote host port to local `localhost` from the thread's **Servers** list or **Forwarded ports** in the command palette.
- On mobile, tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- Turn off **Settings → Sharing & access → Preview tunnel** on the host to disable port forwarding and **Open on this device**; streamed tabs continue working.
- Click **Take control** before typing into an agent's tab, and release control when done.

## Link another environment

Link two T3 Code machines so agents on one can launch, message, delegate to, and manage threads on the other.

1. Enable **Settings → Labs → Linked environments** on both machines.
2. On the source machine, open **Settings → Environments → Linked environments → Link**, drag between machines on the Environments map, or run `tess environment link <address> --pairing-code <code> --access <mode>`.
3. Links are one-way unless you also link back. They expire after 30 days of inactivity and can be revoked in **Settings → Sharing & access** or forgotten from the linked-environments list.

Agents never receive more permission on the target than the link's access level or their own thread mode. Open a delegated task or thread link on a linked machine to follow it live and read-only; pair directly when you need to act there.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or with `tess auth --help`.

- Pass `--scope <scope>` (repeatable) to `tess pair`, `tess auth pairing create`, or `tess auth session issue` to restrict permissions. Pair again with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords. Never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts.
