# Changelog

## 0.1.2

- earwig is on npm: `npx earwig claude` runs it, `npm install -g earwig` installs it.

## 0.1.1

- Windows: a connection of an unrelated program is no longer reported as the command's or the session's. It could happen when that program had got the process id of one that had ended.
- Linux: with `--enforce`, the program that looked up a name is also reported when another socket is opened at the same moment.
- [The limits](docs/limits.md#which-programs-go-through-it) name a warning that Node.js 22 prints under earwig.

## 0.1.0

The first public version, for macOS, Linux and Windows.

- `earwig <command>` lists the hosts that a coding agent, its MCP servers and its shell commands connect to: bytes, and the process that opened each connection.
- `--block`, `earwig lock` and `--frozen` refuse hosts by name, by category, or by a lockfile that you commit. `earwig diff` compares two runs.
- `--enforce` has the system refuse whatever goes around earwig (macOS and Linux).
- `earwig attach` does the same for Claude Code in the desktop app or in an editor, without `--enforce`.
- `earwig trace <file>` tells which sessions of Claude Code and Codex read a file, and how much of it the model was given.
- `--optout telemetry` has the program turn its own telemetry off, for programs that go by `DISABLE_TELEMETRY` or `DO_NOT_TRACK`.
- `earwig report --html` puts the connections and the agent's steps on one timeline.
