# Working on earwig

For coding agents and people new to the code. The rules are in [CONTRIBUTING.md](CONTRIBUTING.md), and what earwig must never do is in [SECURITY.md](SECURITY.md).

## Commands

```bash
npm ci
npm run verify   # the whole check, the same one CI runs
npm test         # compile from scratch and run every test
npm run bench    # what earwig costs against a direct connection
node --test --test-name-pattern='frozen' dist/test/cli.test.js   # one test, after npm run build
```

A change is done when `npm run verify` passes. It fails when a test is skipped, so it needs `curl`, `lsof` on macOS, and on Linux `bwrap` and `nsenter` on a system that lets you use them (`earwig --enforce -- true` tells).

## Try it for real

Tests use local servers. After a change to `proxy.ts`, `run.ts`, `direct.ts`, `attribution.ts`, `windows.ts` or a `fence` file, look at a real recording as well:

```bash
export EARWIG_HOME=$(mktemp -d)   # keeps your runs out of the user's ~/.earwig
node dist/src/cli.js -- curl -sS https://example.com
node dist/src/cli.js report --json
```

Expect one host, the process `curl`, and byte counts above zero.

## What must never break

- A blocked host gets no connection, and `--frozen` refuses every host outside the lockfile.
- Command arguments, request contents, environment values and proxy passwords are never stored or printed.
- The wrapped command keeps its stdout, exit status and signals.
- When earwig does not know something, it says so. It never shows a guess, or a check that did not run, as a result.
- No runtime dependencies, and no requests of earwig's own.

## Writing tests

- Get events from the real proxy (`startProxy` in `test/helpers.ts`). A hand-made event proves nothing about what the proxy emits.
- A new option needs a test that starts at the command line and ends at its effect (`test/contract.test.ts`).
- Break the code by hand once and see the new test fail.
- Code that joins streams or sockets has to hold in whatever order data and ends arrive. Extend the shuffled test in `test/relay.test.ts`.
- `inTerminal` in `test/job.test.ts` runs a test in a terminal, `macOnly`, `linuxOnly`, `windowsOnly` and `unixOnly` in `test/helpers.ts` limit one to a system. Finding processes and connections is a different implementation on each of the three, and your machine runs only one: CI runs all.
