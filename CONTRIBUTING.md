# Contributing

Thanks for looking. A few things keep this project small and trustworthy.

## Ground rules

- **No runtime dependencies.** People run earwig in front of tools that hold their credentials. Everything it executes should be readable in this repository.
- **earwig makes no network requests of its own.** Not for updates, not for the catalog, not for analytics. (`--enforce` has attempts of its own refused by the system, to `192.0.2.1`; none leaves the machine, and `npm run verify` checks the address.)
- **Never store or print command arguments, request contents or environment values.**
- Tests run offline, against servers they start on loopback.

## Catalog changes

The catalog is the part most likely to be wrong, and the easiest to help with.

- One rule: **no source, no row.** `source` must be an `https://` link to the page that states what the host is for, preferably the vendor's own documentation.
- If the vendor lists a host but does not say what it is for, use category `other` and say "purpose not documented" in the note. Do not infer a purpose from the name.
- Use a wildcard only when the vendor documents the whole domain for that purpose.
- An off switch goes into `catalog/opt-outs.json`, with a source as well. If it stops traffic that shares a host with something else, name the host and that traffic under `covers`; the report then points to the switch.
- `npm test` checks that every row has a known category, an owner and a source.

## Code changes

`npm run verify` compiles, runs the tests and checks the ground rules. CI runs the same on macOS, Linux and Windows. One change per pull request, please, with a test that fails without it. [AGENTS.md](AGENTS.md) has the commands and what to look out for.

CI also fails a change that takes earwig over its time budget (`BUDGET` in `scripts/bench.mjs`). Raise a budget only with a measurement in the pull request.

## How changes get in

Pull requests are reviewed, checked and merged here, under your name. The maintainers' own work is done in another repository and comes here as one commit per version, once the whole check has passed on all three systems. [CHANGELOG.md](CHANGELOG.md) says what is in each.

## Reporting a security problem

See [SECURITY.md](SECURITY.md).
