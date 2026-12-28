# Security

## What earwig is trusted with

earwig sits between your tools and the network, so it is worth being precise about what it can and cannot do.

- It sees the destination host and port of each proxied connection, and how many bytes flow.
- It does not terminate TLS and installs no certificate. Request and response contents, including API keys and prompts, stay encrypted end to end between the client and the real server.
- Plaintext `http://` requests pass through it readable, as they would through any network hop. earwig records their host and size, not their contents.
- It listens on `127.0.0.1` only. While a session runs, other processes on the same machine, including those of other users, could use the proxy port. Without a parent proxy that is no more than connecting directly. If you use a parent proxy that needs a password, they can reach the outside through it for as long as the session runs, because earwig adds your credentials to the requests it passes on to that proxy. earwig sends them nowhere else, and leaves them out of `TRACE` requests, whose answer repeats the request. A parent proxy that repeats what it received in other answers would show them.
- When the session is over, the port is free again. A process that the command left running still has the proxy settings, so whoever opens that port next receives its connections. Encrypted ones fail; plaintext ones can be read.

## What earwig does not protect against

Without `--enforce`, earwig is a monitor. A program that ignores proxy environment variables is not blocked. It is reported only if one of its connections was found when earwig looked. `--block` and `--frozen` stop cooperative clients; they are not a security boundary against hostile code.

With `--enforce` (macOS and Linux), the system refuses connections to other machines that do not go through earwig. That stops programs that ignore the proxy. It does not stop one that asks another program, outside the fence, to connect for it, and it does not restrict files. On Linux it is no boundary for a command that runs as root. For code you do not trust, use a virtual machine or a sandbox made for that.

`earwig trace` reads the session records of Claude Code and Codex, and the report page those of Claude Code. They can hold anything you or the agent typed. What is printed are file names, tool names, line numbers and, by `trace`, the agent's own short descriptions of its commands, with what looks like a secret left out. Such a filter can miss one, so look at a page before you share it.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability") and do not open a public issue. Include the earwig version, your platform, and steps to reproduce.

Things we especially want to hear about: a way for a wrapped program to make earwig write misleading entries to a session log or a lockfile, terminal or HTML injection through host names or process names, and any case where earwig stores data it says it never stores.
