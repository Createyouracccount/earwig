# Attach to sessions you do not start in a terminal

[Back to the README](../README.md)

The Code tab of the Claude desktop app and the extension for your editor start Claude Code themselves, so there is nothing to put `earwig` in front of. Attach it to the folder instead:

```bash
earwig attach ~/code/shop
```

From then on the Claude Code sessions in that folder, or in a git worktree of the same repository, go through earwig, and each connection is printed as it is made. `--block`, `--allow`, `--frozen` and [`--optout telemetry`](usage.md#have-a-program-turn-its-telemetry-off) work as they do for a command. Ctrl-C detaches and prints the report. Nothing is blocked after that, and the settings say about telemetry what they said before; to turn something off for good, use the program's own switch (`earwig optouts claude`).

earwig does this with the proxy variables, and with `--optout` the two that turn telemetry off, that Claude Code reads from `.claude/settings.local.json`. It writes them there while it runs and takes them out when it ends, also when it is killed, and leaves the rest of the file alone. After a power failure, or when the helper process that does this is killed too, they stay, and an editor that saves an old copy of the file brings them back. Then run `earwig detach` in the folder, or Claude Code finds nobody at the address.

- **A session that is open already joins within about a second**, and goes back to what it used before when you detach. An answer that is on its way is waited for, up to a minute. If earwig is killed in the middle of one, that question hangs: press Esc and ask again.
- **A session that was started with proxy variables of its own does not join**, because Claude Code prefers those to its settings. Neither do sessions in a subfolder, which have settings of their own. An `http://` proxy that is named in the settings is no obstacle: earwig goes through it.
- **With `--optout telemetry`, an open session stops within about 15 seconds.** What it had collected before may still be sent, once. The features that Claude Code leaves out without telemetry go away in open sessions too, and come back when you detach.
- **MCP servers that were running before do not join.** They keep the environment they were started with. They go on connecting directly, which is reported but not blocked. Start the session again to have them go through earwig. The same helps when an MCP server still looks for earwig after you detached.
- **What goes around the proxy is reported, not stopped.** There is no `--enforce` here. earwig looks at a session once it has come through. Connections that Claude Code itself made before that, or just after, are counted in the report and not listed; there is at least one, to Anthropic, before it reads its settings.
- **It can stay on.** While nothing happens, earwig looks every three seconds, which takes about 1.5% of one core on an Apple M4 Pro. An MCP server that connects for a shorter time can then be missed.
- **Claude Code only.** Tried with Claude Code 2.1.358 on macOS, in the window of the desktop app, on 28 December 2026: with `--block telemetry` the telemetry host got 0 bytes and the conversation went on; with `--optout telemetry` as well, it was not contacted at all in 5 minutes. It has not been tried in an editor, or with a real session on Linux and Windows.
