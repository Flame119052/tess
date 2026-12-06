# Terminal

Open a terminal from your thread to run a shell on its environment. Tess keeps up to 5,000 lines and 8 MiB of scrollback per terminal so you can return to recent output after reconnecting.

To change the shell for new terminals, set `T3CODE_TERMINAL_SHELL` to an executable path or name in the server's environment. Pass the executable alone. Agent commands and project scripts use their own launch settings.

Use `Shift+PageUp` or `Shift+PageDown` to page through output. On iOS or iPadOS, long-press to paste or select text. For fish, Tess sets `no-query-term` at launch. Export `fish_features` in the environment that starts Tess if you need other fish feature flags.
