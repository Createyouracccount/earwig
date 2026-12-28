# earwig

**See every host your coding agent talks to, stop what you do not want, and trace which of your files the model was given.**

Put `earwig` in front of Claude Code, Codex or any other command. When it exits you get the list of servers that it, its MCP servers and its shell commands connected to, how many bytes each one sent, and which process opened the connection.

| You want to know | Type |
|---|---|
| Who does my agent talk to? | `earwig claude` |
| Can I stop that, also for programs that ignore a proxy? | `earwig --enforce --block telemetry claude` ([macOS and Linux](docs/enforce.md)) |
| And in the desktop app, or in my editor? | `earwig attach` ([more](docs/attach.md)) |
| Did an agent read this file, and how much of it did the model get? | `earwig trace customers.csv` ([more](docs/trace.md)) |

![earwig wrapped around Claude Code: five hosts, bytes sent and received, and the process that opened each connection](docs/demo.svg)

<details>
<summary>The same output as text</summary>

```console
$ earwig claude -p "Reply with the single word: ok"
ok

earwig · claude · 5 hosts · 215.3 kB sent · 717.8 kB received · 22 connections · 9s

  HOST                                 CONNS         SENT     RECEIVED  OPENED BY
  Model API
  api.anthropic.com                       10     177.8 kB     109.3 kB  claude
  generativelanguage.googleapis.com        1       2.4 kB       8.3 kB  node gcli
  MCP
  mcp-proxy.anthropic.com                  6      24.5 kB     575.8 kB  claude
  Telemetry
  http-intake.logs.us5.datadoghq.com       1       1.5 kB       4.2 kB  claude
  Package registries
  registry.npmjs.org                       4       9.0 kB      20.2 kB  npm exec @rlabs-inc/gemini-mcp, npm exec …

  PROCESS                                              CONNS         SENT  HOSTS TRIED
  claude                                                  17     203.8 kB  api.anthropic.com, mcp-proxy.anthrop…
  └ npm exec @modelcontextprotocol/server-github           1       2.3 kB  registry.npmjs.org
  └ npm exec @modelcontextprotocol/server-sequentia…       1       2.3 kB  registry.npmjs.org
  └ npm exec @rlabs-inc/gemini-mcp                         1       2.2 kB  registry.npmjs.org
    └ node gcli                                            1       2.4 kB  generativelanguage.googleapis.com
  └ npm exec @upstash/context7-mcp                         1       2.2 kB  registry.npmjs.org

  Telemetry hosts were contacted. `earwig optouts` lists each vendor's documented off switch.
  earwig sees host names and byte counts only. It cannot read encrypted traffic.
```

</details>

That is a real capture: Claude Code 2.1.346 on macOS, 24 December 2026, in an empty directory, on a machine with four MCP servers configured.

- A one-word answer took 22 connections to 5 hosts and sent 215 kB. Later runs of the same prompt sent about 1 MB.
- A Datadog log intake host was contacted. Anthropic documents this as operational telemetry, and how to turn it off: `earwig explain <host>` prints both.
- Every MCP server asked the npm registry something at startup, and one of them (`node gcli`) called a Google model API.

Your setup will produce different numbers. That is the reason to run it.

## Install

Needs Node.js 20 or later, on macOS, Linux or Windows. No runtime dependencies, no certificate, no account.

earwig is not on npm yet. Run it straight from this repository:

```bash
npx --allow-git=root github:Createyouracccount/earwig claude
```

(npm before version 12 does not need `--allow-git=root`.) Without an install, write all of `npx --allow-git=root github:Createyouracccount/earwig` wherever this page says `earwig`. Or install it from a clone, which gives you the command:

```bash
git clone https://github.com/Createyouracccount/earwig
cd earwig
npm install
npm link
```

A first run that costs nothing:

```bash
earwig curl https://example.com
```

Then put `earwig` in front of what you normally type. Interactive sessions work as usual, Ctrl-C included, and the report prints at the end.

```bash
earwig claude
earwig codex
earwig -- npm install
```

## What you can do with it

**Watch, read again, compare.** `earwig watch` shows connections live from a second terminal. `earwig report --html report.html` writes a page with a timeline, and `earwig diff` shows what changed since the last run of the same command: after an update, a new MCP server, or an off switch you want to check. [More](docs/usage.md)

![Claude Code reads a file, runs commands and writes a file, above the connections that were open at the time; a curl that tried to go around earwig is marked as refused](docs/timeline.png)

**Block.** By category, host or pattern. A blocked connection gets a `403` and never leaves your machine. [More](docs/usage.md#block-a-category-or-a-host)

```bash
earwig --block telemetry,error-reporting -- claude
```

**Turn telemetry off at the source.** Claude Code also sends some to the host of its model, where no block can reach it. This has it stop, for one run. [More](docs/usage.md#have-a-program-turn-its-telemetry-off)

```bash
earwig --optout telemetry -- claude
```

**Lock the list of hosts**, the way a package lockfile does. `earwig lock` writes the hosts of the last session to `earwig.lock`. `--frozen` then refuses every other host, and `--fail-on-new` makes a CI job fail when there is one. [More](docs/usage.md#lock-the-list-of-hosts)

```bash
earwig lock
earwig --frozen -- claude
```

**Close the way around it.** Some programs ignore proxy settings. With `--enforce` the system refuses every connection to another machine that does not go through earwig. [More](docs/enforce.md)

```bash
earwig --enforce -- claude
```

**Attach to the desktop app or an editor.** Claude Code sessions in the folder go through earwig until you press Ctrl-C, also the ones that are open already. [More](docs/attach.md)

```bash
earwig attach ~/code/shop --block telemetry
```

**Trace a file.** Which agent sessions on this machine touched it, and how much of its text went to a model. This reads the records that Claude Code and Codex keep anyway, so it works for past sessions too. [More](docs/trace.md)

```text
$ earwig trace customers.csv

earwig trace · customers.csv · 16.1 kB · 301 lines

  19% of its text was given to a model: 57 of 301 lines, in full or in part.

  Claude Code (sdk-cli) · shop · claude-haiku-5-5
  2026-12-27 21:22:45  Read  gave the model 45 lines (15%)    customers.csv
  2026-12-27 21:22:48  Bash  gave the model 12 lines (4%)     Show last 12 lines of customers.csv
  2026-12-27 21:22:55  Bash  gave the model none of its text  Count lines in customers.csv and list folder
```

## Used with real agents

One small job, given to three agents through earwig on 26 December 2026, on macOS: *fix the bug that makes these tests fail, run the tests, then install the npm package `ms`.* All three finished it.

| Agent | Hosts | Sent | What stood out |
|---|---|---|---|
| Claude Code 2.1.346 | 5 | 1.6 MB | 210 kB went to a Datadog telemetry host. Four MCP servers asked the npm registry something at startup, and one called a Google model API; the job needed none of them. |
| Codex CLI 0.179.0, with GPT-6.2-Sol | 3 | 278 kB | 50 connections to `chatgpt.com`, and 30 kB of metrics to `ab.chatgpt.com`. |
| OpenCode 1.19.6, with a free hosted model | 2 | 313 kB | On its first start in a new home folder, it downloaded 26 MB from the npm registry. |

- **Blocked telemetry, work goes on.** With `earwig --block telemetry`, Codex still answered, and its metrics host `ab.chatgpt.com` got 0 bytes. What it sends to `chatgpt.com` cannot be blocked this way, as that is the model API.
- **A command the agent ran was stopped.** OpenCode, locked to its two hosts with `--frozen`, was asked to run `curl https://example.com`. `curl` got a `403`, and the report named the host, `curl` and the agent above it.

## What works where

| | macOS | Linux | Windows |
|---|---|---|---|
| Hosts, bytes, and the program behind each connection | yes | yes | yes |
| `--block`, `--frozen`, `earwig.lock`, `diff` | yes | yes | yes |
| Finding connections that go around the proxy | yes | yes | yes |
| `attach`, `trace`, report pages, `watch` | yes | yes | yes |
| `--enforce` | yes | yes, with [`bubblewrap`](docs/enforce.md#on-linux) | no; inside WSL 2 |

The tests run on macOS, Ubuntu and Windows Server. Whole jobs with a logged-in agent were tried on macOS only.

## What earwig cannot see

Read this before you rely on it. [The full list](docs/limits.md)

- **Without `--enforce` it is a monitor.** A program that ignores proxy settings goes straight out. earwig looks for such connections and reports the address, but it can miss a short one and cannot stop any.
- **`--enforce` is a fence around the network, not a cage for hostile code.** It does not restrict files, and a program can ask another one outside the fence to connect for it.
- **Host names only.** earwig never decrypts, so it cannot tell what the bytes were. Some vendors send telemetry to the same host as the model API, and `--block telemetry` cannot stop that part. `--optout telemetry` can, in programs that go by it; `earwig optouts` lists the others' switches.
- **Byte counts include TLS overhead**, and one connection can carry many requests.

## What it keeps, and what it costs

earwig makes no network requests of its own. Session logs stay in `~/.earwig`, readable by you only. They hold hosts, byte counts, times and short process names such as `git fetch`, and never the rest of a command line, environment variables, URLs or contents. [How it works](docs/how-it-works.md)

It adds 0.1 s to the start of a command (0.5 s on Windows), less than 0.1 ms to a request on an open connection, and 3 to 11 ms to a new connection (53 to 88 ms on Windows). [How that was measured](docs/how-it-works.md#what-it-costs)

Hosts are looked up in a catalog of 250 patterns. One rule: **no source, no row.** Each entry links to the page that says what the host is for. A host that is not in it is shown as "Not in catalog", never guessed. If a row is wrong, please open an issue with the link that shows it.

## Compared with other tools

- **[sandbox-runtime](https://github.com/anthropics/sandbox-runtime)** by Anthropic is there to confine, files included. earwig is there to show what happened, and can fence off the network while it does.
- **[AgentSight](https://github.com/eunomia-bpf/agentsight)** looks deeper than earwig: at files, processes and the text of model calls, on Linux and with root. On macOS and Windows it reads the records that the agents keep. It observes; its README names no way to block.
- **[Pipelock](https://github.com/pipelab-org/pipelock)** and **[iron-proxy](https://github.com/paradigmxyz/iron-proxy)** are firewalls for agents, for servers or a company. They look into the traffic, which takes a certificate of theirs, and have far more kinds of rules.
- **mitmproxy** and other intercepting proxies decrypt traffic, so they can show request bodies, and need a trusted certificate. With earwig your API keys stay inside TLS.
- **System firewalls** see every connection of the whole machine. earwig works per run, names the child process that sent the traffic, and gives you a policy file for the repository.

## Development

```bash
npm install
npm run verify
```

That compiles, runs every test, and checks what no test can, such as that nothing but the proxy opens a connection. It needs `curl`, and `bubblewrap` on Linux, but no network. The code is TypeScript in `src/`; start with `proxy.ts`, `relay.ts` and `attribution.ts`. [CONTRIBUTING.md](CONTRIBUTING.md) has the rules, and [SECURITY.md](SECURITY.md) says what earwig is trusted with.

*To earwig (verb, British, informal): to eavesdrop.*

## License

MIT
