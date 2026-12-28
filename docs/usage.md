# Using earwig

[Back to the README](../README.md)

`earwig --help` lists every option. If you run earwig through `npx`, write that whole command in place of `earwig`.

## Watch, and read a session again

```bash
earwig watch
```

prints each connection of every running session as it opens, with the programs that led to it. What the same program does again at the same host is counted, and said at most once a minute, as in `(25 more since 36.6s)`.

```bash
earwig report --html report.html
```

writes the last session as one self-contained page: a timeline, and a table of every connection. When Claude Code ran, its steps are above the connections on the same time axis: files read, commands run, files written. `earwig report` alone prints the text again, `earwig sessions` lists what there is.

The run itself can write both, which leaves the command's own output alone:

```bash
earwig --json=report.json --html report.html -- claude -p "hello"
```

The JSON has a `format` number that changes when a field changes its meaning.

## See what changed between two runs

```bash
earwig diff
```

compares the newest session with the last finished one before it of the same program: hosts that are new, hosts that are gone, and hosts whose outcome or amount sent changed a lot. This is Claude Code run twice with the same prompt, the second time with `DISABLE_TELEMETRY=1`:

```text
earwig diff · claude
  before  20261224-080935-574-533f · 5 hosts · 964.6 kB sent
  after   20261224-080940-911-e1a5 · 4 hosts · 238.5 kB sent

  NO LONGER TRIED (1)                   CATEGORY          SENT  OPENED BY
  - http-intake.logs.us5.datadoghq.com  Telemetry      98.9 kB  claude

  CHANGED (1)                           SENT BEFORE   SENT AFTER
  ~ api.anthropic.com                      829.3 kB     194.2 kB  ÷4.3
```

`earwig diff <older> <newer>` compares any two sessions. Name them yourself when two different jobs have the same program name, as `node a.js` and `node b.js` do: earwig does not store arguments.

## Ask what a host is

```bash
earwig explain http-intake.logs.us5.datadoghq.com
```

prints the owner, the purpose and the page that says so. `earwig optouts claude` lists the off switches that earwig knows, each with its source. Where there is one, it is better than blocking.

## Block a category or a host

```bash
earwig --block telemetry,error-reporting -- claude
```

| Rule | Covers |
|---|---|
| `telemetry` | every catalog host of that category; `earwig --help` lists the names |
| `api.example.com` | that one name, on every port, and none of its subdomains |
| `*.example.com` | everything below `example.com`, but not `example.com` itself |
| `*` | every host except this machine itself (with `--proxy-localhost`, that too); combine it with `--allow` |

`--allow` wins over `--block`. A rule that could never match, such as a misspelt category or a URL, is refused before your command starts.

**`--block telemetry` does not stop all telemetry.** Some vendors send it to the same host as the model API: Anthropic documents that for `api.anthropic.com`, and the source of Codex CLI does it with `chatgpt.com`. Blocking those would stop the agent itself. Have the program turn it off instead.

## Have a program turn its telemetry off

```bash
earwig --optout telemetry -- claude
```

sets `DISABLE_TELEMETRY=1` and `DO_NOT_TRACK=1` for the command and what it starts, for this run only. Claude Code, `gh` (unless `GH_TELEMETRY` is set), `huggingface_hub` and Cline document that they go by one of them. Tried with Claude Code 2.1.358 on macOS: its telemetry host was not contacted, and its debug log showed none of the event batches that it otherwise sends to `api.anthropic.com`, which `--block` cannot stop.

- **The report says whether a telemetry host was reached through earwig all the same**, and by which program. It cannot tell what went to the host of the model.
- **Other programs have switches of their own.** Codex does not go by these variables: put `[analytics] enabled = false` in its `config.toml`. `earwig optouts` lists what is known, and `--block telemetry` can be used at the same time.
- **Claude Code then leaves out some features**, such as `/ship` and skills from MCP servers. [Its documentation has the list](https://code.claude.com/docs/en/env-vars#features-that-need-feature-flag-fetching).

## Lock the list of hosts

```bash
earwig lock
```

adds the hosts that the last session reached to `earwig.lock`, a small sorted JSON file. If that was another command, name the session: `earwig lock <session>`, from the list of `earwig sessions`. Nothing is ever removed for you: delete a line by hand when a host should no longer be allowed. Commit the file. From then on:

```bash
earwig --frozen -- claude
```

refuses every host that is not in it, except what `--allow` names. Addresses of your own machine are let through, unless you pass `--proxy-localhost`. For CI, where you want a failure and not a block:

```bash
earwig --fail-on-new -- your-agent-command
```

lets traffic through, names the hosts that are not in the lockfile, and exits with status 3 if the command itself succeeded. Hosts that your own `--block` refused do not count. Both refuse to start without a readable lockfile.

## Find what went around the proxy

A proxy only sees programs that use it. So several times a second earwig also looks at the TCP connections of your command and its child processes, and lists those that do not end at earwig:

```text
  WENT AROUND EARWIG  OPENED BY
  1.1.1.1:443         Python

  1 address was reached directly, not through earwig: no host name, no byte count, no blocking.
```

```bash
earwig --fail-on-direct -- your-agent-command
```

exits with status 3 when there was one, or when every attempt to look failed. When the command was over before the first look, or only some looks failed, the report says so and the status stays. `--no-direct-scan` turns the search off. [What it can miss](limits.md#what-went-around-the-proxy)

## When the command leaves something running

earwig then stays until that has been quiet for 2 seconds, for a minute at most; Ctrl-C ends the wait. After that the proxy is gone, and a background process that opens a new connection fails, because it still has the proxy settings. To watch a server or a daemon, wrap it in the foreground. For a job that should outlive its terminal, put `nohup` inside: `earwig nohup ./job.sh &`.

## Exit status

| Status | Meaning |
|---|---|
| the command's own | it ran and ended by itself; `128+n` if signal `n` ended it |
| `126`, `127` | the command could not be run, or was not found, as in a shell |
| `1` | earwig itself could not do what you asked, for instance read the lockfile |
| `2` | a wrong option; nothing was run |
| `3` | the command succeeded, but `--fail-on-new` or `--fail-on-direct` found something |
