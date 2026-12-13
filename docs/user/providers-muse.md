# Muse Code

[Muse Code](https://dev.meta.ai/docs/muse-code) runs on the Tess host and starts disabled.

## Set up Muse Code

1. Install Muse on the host and run `muse login` as the server user.
2. Select the host under **Settings → Providers**, enable **Muse Code**, and refresh. Set **Binary path** if the executable is outside `PATH`.

If you allow **Usage access** for Muse, Tess checks your subscription with `muse usage --json` when your launcher supports it. Turning access off stops these checks. A chat can still report its own usage. A saved model list can still appear after you sign out. If Muse asks for a login, run `muse login` on that computer, approve the code in your browser and refresh **Muse Code** in **Settings → Providers**. A status check never starts a chat or signs you in.

Sign-in sharing can install Muse on another computer. Each computer needs its own browser approval for your subscription. To stop using that computer, turn off Muse there. Run `muse logout` there only if you also want to sign out of the launcher for that user.

- Set `META_API_KEY` under the instance's **Environment** settings to bill through that key. It takes precedence over `muse login`. A key merely inherited by the server is ignored.
- Instances without their own `META_API_KEY` share the login on the host.
- Update through the provider card if Tess recognizes the Muse launcher. Otherwise update on the host.

## Models, permissions, and limitations

- **Models**: Reported by Muse on the host (refresh provider status after config changes). If a listed model fails with an access error, pick another or add an allowed ID under **Custom models**.
- **Permission modes**: **Supervised** asks before commands and edits; **Auto** uses Muse's own reviewer; **Full access** runs without approval prompts. **Auto-accept edits** is unavailable.
- **Skills**: Muse loads its own skills (`muse skills` on the host); they do not appear in the composer's `$` menu.
- **Forks & rewind**: Forking starts a new session with copied conversation context; conversation rewind is not supported.
- **T3 tools**: Muse can use Tess's MCP tools when reachable (turns continue without them if unavailable).
