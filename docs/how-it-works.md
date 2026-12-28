# How it works

[Back to the README](../README.md)

1. earwig starts a forward proxy on `127.0.0.1`, on a random port, and runs your command with `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NODE_USE_ENV_PROXY=1` set. Child processes inherit them.
2. An HTTPS client asks the proxy for a tunnel: `CONNECT api.example.com:443`. earwig reads that one line, opens the TCP connection and counts bytes in each direction. The TLS session stays end to end between the client and the real server, so there is no certificate to install.
3. For each connection, earwig finds the process that owns the client socket (`netstat` on macOS and Windows, `/proc` on Linux; no root needed) and walks up its parents to the command you wrapped.
4. The host is looked up in the catalog.
5. Several times a second, the connections of the command and its child processes are listed. Those that do not end at earwig are recorded as having gone around it. With [`--enforce`](enforce.md) the system refuses them.
6. Events are appended to `~/.earwig/sessions/<id>.jsonl`.

## earwig's own behaviour

- It makes no network requests of its own, and listens on loopback only.
- Session logs stay in `~/.earwig` (`EARWIG_HOME` moves them), readable by your user only (on Windows because they are in your profile). A log holds, per connection, the host, port, category, verdict, byte counts, times, and the pid and short names of the process and its parents; and for the session, the name of the wrapped program, its exit status, the platform, and the id of a Claude Code session if there was one. It does not hold the working directory, environment variables or URLs. If it cannot be written to its end, for instance because the disk is full, the report says so.
- Arguments of the command are never stored, because they can contain prompts and secrets. A process label keeps at most a script, package or subcommand name: `node server.js`, `npm exec @scope/pkg`, `git fetch`.
- `earwig trace` and the steps on a report page read the agents' records and never change them. A page has file names and tool names in it, so look at it before you pass it on.
- Traffic to `localhost` is left alone unless you pass `--proxy-localhost`. Your command sees only the loopback entries of your `NO_PROXY`; the others would go around `--block` and `--frozen` unseen.
- If you already use an `http://` proxy, earwig goes through it, and hosts in your `NO_PROXY` directly. A SOCKS or `https://` proxy is not supported yet: earwig says so and connects directly. Behind a proxy, reaching the proxy is not reaching the host: a plaintext request without a clear answer is tagged `[unconfirmed]` and stays out of the lockfile.
- On Windows, earwig keeps one PowerShell running while it works, because nothing smaller there lists processes with their parents. Where PowerShell is not allowed, connections are recorded without the program behind them, and those that go around the proxy are not found.

## What it costs

Medians of `npm run bench`, which runs a client against a server on the same machine, directly and through earwig. Mac: Apple M4 Pro, Node 26. Linux and Windows: GitHub's hosted machines, Node 24.

| earwig adds | Mac | Linux (2 cores) | Windows |
|---|---|---|---|
| to the start of a command | 0.10 s | 0.10 s | 0.50 s |
| to a request on a connection that is already open | 0.03 ms | 0.06 ms | 0.04 ms |
| to a new connection | 6 to 11 ms | 3 to 8 ms | 53 to 88 ms |
| the same with `--no-attribution --no-direct-scan` | 0.15 ms | 0.7 ms | 0.6 ms |
| **and it moves, on one connection** | 3,060 MB/s | 550 MB/s | 640 MB/s |
| **using, while your command waits** | 125 to 140 MB, 6 to 7% of one core | 65 to 90 MB, 2 to 3% of one core | not measured |

- A new connection waits until the system has said which process opened it. Without the wait, a quick connection would be gone before anyone had looked.
- The processor time while waiting is the search for connections around the proxy. `--no-direct-scan` brings it to about 1% of one core. In the first five seconds earwig looks more often, which takes two to three times as much.
- Would Rust be faster? [`scripts/bench-relay.rs`](../scripts/bench-relay.rs), 80 lines that only pass bytes on, moves two to three times the bytes in a hundredth of the memory. What can be felt, the wait on a new connection, is time spent asking the system about processes, and stays the same in any language.

## The catalog

`catalog/hosts.json` maps host patterns to an owner and a purpose: model APIs, sign-in, MCP, telemetry, error reporting, feature flags, updates, package registries, code hosts. `catalog/opt-outs.json` lists documented off switches.

Each entry links to the page that states what the host is for. Where a vendor lists a host without saying why, the note says so and the category is `other`. A source that is not the vendor's own page carries a confidence level, which `earwig explain` prints.
