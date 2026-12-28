# What earwig cannot see

[Back to the README](../README.md)

- **Without `--enforce` it is a monitor.** It sees programs that honour proxy environment variables. One that ignores them goes straight out: earwig reports the connection if it was open when it looked, and cannot stop it. [`--enforce`](enforce.md) refuses such connections on macOS and Linux. It is a fence around the network, not a cage for hostile code.
- **Host names only.** earwig cannot tell what the bytes were. Some hosts carry several kinds of traffic: Anthropic documents that `api.anthropic.com` also carries feature flags and telemetry events, so the "Model API" row is not only prompts.
- **Byte counts include TLS overhead.** A tunnel is one row however many requests ran inside it, so "connections" is not "requests". Only for plaintext HTTP is each request recorded.
- **A connection that never got through is not contact.** DNS failures, refusals and timeouts are tagged `[unreachable]` or `[n failed]`, count 0 bytes and stay out of the lockfile.
- **Rules match the host that the program asked for.** Another spelling of the same host does not get past a rule. The same server reached by its IP address does get past a rule for its name, and what a request says inside (the SNI, the `Host` header) is not checked against it. `--frozen` refuses everything that is neither listed nor named by `--allow`, IP addresses included.

## Which programs go through it

Checked on macOS, on 24 and 26 December 2026:

| Goes through earwig | Goes around it |
|---|---|
| Claude Code 2.1.346, Codex CLI 0.179.0, OpenCode 1.19.6 | An agent CLI that switches proxies off in its code |
| Gemini CLI 0.74.1 (only its first two connections were seen, without a valid key) | `ssh`, and `git` over SSH |
| `curl`, `git` over HTTPS, `gh`, `npm`, `pip` | Docker image pulls (the daemon makes them) |
| Node.js `fetch` and `https` on Node 22.21+ and 24.5+ (Node 22 then prints that `EnvHttpProxyAgent` is experimental) | The same on older versions of Node.js |
| Python `urllib`, `requests`, `httpx`, and the `openai` and `anthropic` packages | Python `aiohttp`, unless the program passes `trust_env=True` |
| | DNS lookups, raw sockets, QUIC |

## What went around the proxy

earwig looks at the open TCP connections several times a second. That is a sample, not a trace.

- What stays open for a second or longer is found. For requests that are over in a fraction of a second it depends. On one Mac:

  | A direct request that takes 0.1 to 0.2 s | Found |
  |---|---|
  | `earwig curl --noproxy '*' …`: curl is the wrapped command | 40 of 40 |
  | an agent CLI that switches proxies off | 40 of 40 |
  | a Python script using `aiohttp`, which cuts the connection off | 22 of 40 |
  | `curl` started by a shell script 0.8 s into the run | 51 of 80 |

- macOS lists a connection that this side closed for half a minute more, also when its process has ended; a child process that was over before earwig had seen it is still missed. Linux and Windows do not, so there only what is open at the moment of a look is found: up to ten looks a second in the first five seconds, then up to four on Linux and two on Windows.
- It gives an address and a process, not a host name or a byte count.
- UDP is not looked at, and so neither are ordinary DNS lookups and QUIC. Loopback connections are ignored unless you pass `--proxy-localhost`.
- Connections that the command accepted are left out. Before macOS 13, on Linux and on Windows they are told apart by their listener, and one whose listener closed before the first look is listed.
- On Linux, what a program started with `sudo` has open cannot be read.
