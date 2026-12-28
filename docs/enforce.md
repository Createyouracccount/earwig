# Make earwig the only way out

[Back to the README](../README.md)

`--block` and `--frozen` hold for programs that use the proxy. `--enforce` adds a fence for those that do not: the system refuses every connection that your command, or anything it starts, opens to another machine. What is left is earwig, which passes on what your rules allow.

```text
$ earwig --enforce -- sh -c 'curl -sS https://example.com -o /dev/null; curl -sS --noproxy "*" https://1.1.1.1'
curl: (7) Failed to connect to 1.1.1.1 port 443 after 0 ms: Couldn't connect to server

  HOST                   CONNS         SENT     RECEIVED  OPENED BY
  Not in catalog
  example.com                1        585 B       4.9 kB  curl

  REFUSED (NOT THROUGH EARWIG)  TRIED BY
  port 443                      curl
```

No password is asked for, and files are not restricted. The list of refused attempts can have gaps. What is missing there was refused all the same.

**It stops programs that go around the proxy, not a program that is out to get around you.** A program can ask another one that runs outside the fence to connect for it: a browser, a Docker daemon, a service of the system. `ssh`, and `git` over SSH, do not use the proxy, so they are refused.

## On macOS

It uses the sandbox that is built in, so there is nothing to install. Claude Code, Codex and OpenCode worked as usual with it on macOS 15.7.

- **An agent's own sandbox cannot start inside it.** macOS does not nest them. Codex answers, but the commands it runs in its own sandbox fail, unless you turn that off, which also takes away its protection of your files.
- `sudo`, `top` and other programs that run with the rights of root do not start. `ps` is let through.
- Servers on this machine stay within reach. `--proxy-localhost` closes them, except to what goes through earwig.
- The report has the program and the port of a refused attempt, not the address, and leaves out quick repeats. That is all macOS tells.
- To know that macOS still reports refusals, earwig has an attempt of its own refused every five seconds, to `192.0.2.1`, an address that belongs to nobody. It never leaves the machine.
- Apple has marked `sandbox-exec` as deprecated for years. It works on current versions, and that is no promise.

## On Linux

Your command gets a network of its own with nothing in it but earwig. That takes `nsenter`, which nearly every distribution has in place, and `bwrap`:

```bash
sudo apt install bubblewrap
```

(`sudo dnf install bubblewrap` on Fedora, `sudo pacman -S bubblewrap` on Arch.) Ubuntu 24.04 lets a program do this only if an AppArmor profile allows it, and has none for `bwrap`. This adds one, once:

```bash
printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,\n}\n' | sudo tee /etc/apparmor.d/bwrap && sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

It gives every user of the machine the use of `bwrap` with new namespaces, as on most other distributions. If something is missing, earwig says what, and does not start your command.

- The report names the hosts that a program looked up. Of an attempt to reach an address without a lookup, Linux only says that there was one.
- **`localhost` is the command's own.** Servers it starts cannot be reached from outside, for instance by your browser. Servers that run on the machine already are reached with `--proxy-localhost`, by programs that use the proxy; the ones that the command starts are then out of their reach.
- `/etc/resolv.conf` names earwig, and the folders of the system's own name services in `/run` are empty. All other files are as they are elsewhere.
- An agent's own sandbox, when it is made with `bwrap` as well, starts inside it. `sudo` does not work inside.
- For root it is no boundary, and inside a container it is usually forbidden.

## On Windows

Windows lets only an administrator set up such a fence, so the option is refused with a message. Inside WSL 2, earwig is the Linux version. Without it, `--block` and `--frozen` still hold for programs that use the proxy, and `--fail-on-direct` tells you when one did not.
