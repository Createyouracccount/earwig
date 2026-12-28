# Changelog

## 0.1.0

The first public version, for macOS, Linux and Windows.

- `earwig <command>` lists the hosts that a coding agent, its MCP servers and its shell commands connect to: bytes, and the process that opened each connection.
- `--block`, `earwig lock` and `--frozen` refuse hosts by name, by category, or by a lockfile that you commit. `earwig diff` compares two runs.
- `--enforce` has the system refuse whatever goes around earwig (macOS and Linux).
- `earwig attach` does the same for Claude Code in the desktop app or in an editor, without `--enforce`.
- `earwig trace <file>` tells which sessions of Claude Code and Codex read a file, and how much of it the model was given.
- `--optout telemetry` has the program turn its own telemetry off, for programs that go by `DISABLE_TELEMETRY` or `DO_NOT_TRACK`.
- `earwig report --html` puts the connections and the agent's steps on one timeline.
