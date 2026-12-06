# Remote access

Keep Tess running on the computer that holds your projects. To use it from another device, give that device a route to the host and pair it once.

## Pair over a LAN or private network

1. On the host, turn on **Network access** in **Settings → Sharing & access**. For a CLI host, run `tess up --lan` for a background service or `tess serve --lan` in the foreground.
2. Create a one-time pairing link from **Sharing & access**, or run `tess pair` on the host.
3. Open the pairing URL on the other device. On a compatible mobile client, use the pairing QR code or link.

Under **Settings → Environments**, add or reorder routes for a host you reach over several networks. Manage paired clients and revoke sessions under **Sharing & access**. A session unused for 30 days must pair again. Treat pairing URLs and codes as passwords.

### Tailscale HTTPS

On a tailnet with HTTPS certificates enabled, turn on **Tailscale HTTPS** in **Sharing & access** or run `tess serve --tailscale-serve` on a CLI host. Use `tess pair --tailscale` to create a pairing link. On Linux, set up [Tailscale operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission) first.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment → SSH**. Enter the SSH host or an alias from your SSH config. Tess starts or reuses a server and forwards its port. Install your agent CLIs on the remote host and make sure their executables are available to a non-interactive login shell.

## Browser on a remote environment

Web and mobile can display browser tabs running on the host. Desktop can open a tab locally for a remote thread and forward its `localhost` requests back to the host. To forward a port, use the thread's **Servers** list or **Forwarded ports** in the command palette. **Sharing & access → Preview tunnel** controls port forwarding.

## Link another environment

To let agents work across hosts, enable **Settings → Labs → Linked environments** on both and use **Settings → Environments → Linked environments → Link** on the source host. The link only grants the selected permissions and direction. Revoke it under **Sharing & access** when finished.

### Read a linked machine's threads

Open a linked thread or delegated task to follow it live. Pair with the remote host directly when you need to act there as a client.
