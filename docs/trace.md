# Trace a file

[Back to the README](../README.md)

```bash
earwig trace customers.csv
```

![A trace as a page: the first 45 lines and the last 12 of the file are filled in, the rest is empty](trace.png)

Claude Code and Codex keep a record of every session on your machine. `trace` looks the file up in all of them: which sessions touched it, with which tool, and how much of its text went to the model. That covers sessions that never ran under earwig, those of desktop apps and editors included. `--html <file>` writes a page that shows which parts were given, and `--json` prints all of it.

It compares runs of words, so quotes, line numbers and other decoration do not matter, nor whether the text came from `Read`, `cat`, a script, an attached file or your own message. It points out commands that name the file next to `curl`, `scp` and the like, and MCP servers that got the path or the text. It shows what the agent said a command was for, with anything that looks like a secret left out, or the name of the program, and not the command itself. Look at a page before you share it.

What it cannot tell:

- **Whether something left the machine.** "Given to a model" means that it was in what the agent handed to the model. The record has that also when the request was blocked or failed. The report on the connections shows how much went where, but not which text.
- Figures that were worked out from the file, such as sums, are not recognised. Nor is a copy under another name.
- Only records with the file's name in them are looked at. Lines that you pasted into a session that never mentions the file are not found.
- The file is compared as it is now. If it was changed since, older text is not found.
- Very short lines are not counted. Of a line that the file has several times, which one was given can be a guess.
- Pictures, PDFs, other files that are not text, and very large ones are listed without a share.
- The records are the vendors' own and undocumented. A deleted record is gone, and a new version of an agent can change the format. Records of other agents are not read.
