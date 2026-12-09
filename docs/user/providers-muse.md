# Muse Code

[Muse Code](https://dev.meta.ai/docs/muse-code) runs on the Tess host and starts disabled.

## Set up Muse Code

1. Install Muse on the host and run `muse login` as the server user.
2. Select the host under **Settings → Providers**, enable **Muse Code**, and refresh. Set **Binary path** if the executable is outside `PATH`.

The provider status does not check login. Run `muse login` if a turn fails because the host is signed out.

- Set `META_API_KEY` under the instance's **Environment** settings to bill through that key. It takes precedence over `muse login`. A key merely inherited by the server is ignored.
- Instances without their own `META_API_KEY` share the login on the host.
- Update through the provider card if Tess recognizes the Muse launcher. Otherwise update on the host.

## Models, permissions, and limitations

<<<<<<< HEAD
- Models come from the Muse host. Refresh after a config change. If you lack access to a listed model, choose another one or enter an allowed ID in **Custom models**.
- Pick **Supervised** or **Full access**. Muse does not provide **Auto** or **Auto-accept edits**.
- Run `muse skills` on the host to see its skills. They are outside the composer's `$` menu.
- Forking starts a fresh session with copied context. Muse cannot rewind its conversation.
- Muse can use Tess MCP tools when reachable and continues turns if they are unavailable.
=======
- **Models**: Reported by Muse on the host (refresh provider status after config changes). If a listed model fails with an access error, pick another or add an allowed ID under **Custom models**.
- **Permission modes**: **Supervised** asks before commands and edits; **Auto** uses Muse's own reviewer; **Full access** runs without approval prompts. **Auto-accept edits** is unavailable.
- **Skills**: Muse loads its own skills (`muse skills` on the host); they do not appear in the composer's `$` menu.
- **Forks & rewind**: Forking starts a new session with copied conversation context; conversation rewind is not supported.
- **T3 tools**: Muse can use T3 Code's MCP tools when reachable (turns continue without them if unavailable).
>>>>>>> 3f3643b93ee62e1eb509270f9c280890fb3fca96
