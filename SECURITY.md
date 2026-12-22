# Security

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

## Reporting a problem

Report it privately through [GitHub's private vulnerability reporting](https://github.com/easthillcc/marmalade-open-press/security/advisories/new), not in a public issue. Say what an attacker can do, and how, with the smallest input that shows it. You will get an answer within a week.

## What counts

The tool reads files and pages you give it and writes PDFs and TIFFs. Problems worth reporting include:

- an HTML page, PDF, ICC profile or colour table that makes the tool read or write files outside what it was asked to;
- a way to run a command through the Ghostscript step, which runs with `-dSAFER` in a scratch folder of its own, and only when the Ghostscript engine is asked for;
- an input that makes the tool hang or use memory without end, the native engine included: it reads fonts, images and content streams from the PDF with parsers of its own.

## What to know before you point it at the web

`render` opens the page in Chromium, through Playwright, and runs its scripts, as a browser would. Playwright starts Chromium with Chromium's own sandbox switched off, and the tool does not change that. Give it pages you trust, or run it in a sandbox or a container. A page can load other resources from the network or from `file://` addresses, as any page in a browser can.

The native engine, which makes PDF/X-1a, PDF/X-3 and TIFF by default, runs inside the Node process and starts no other program. It reads the PDF that `convert` wrote, so what a hostile page can put in front of it is what Chromium agrees to print.

Ghostscript is a separate program with its own security record. It is run only with `--engine ghostscript` (or `OPEN_PRESS_ENGINE=ghostscript`). If you use it, keep it up to date.

## The MCP server

`open-press mcp` lets an AI assistant run the tool. It does what the command line does and no more, but the one who chooses what to open and where to write is now the assistant. By default it opens any page it is given, reads any profile or colour table it is given, and writes the output at any path it is given, over a file that is already there. It is not confined to a folder unless you confine it. Give it to an assistant you would let run the command line, and keep your client's approval of tool calls switched on if it has one.

To confine it, set `OPEN_PRESS_ROOT` to a folder in the server's environment. The output, the profile, a colour table path and an input that is a file path or a `file://` URL must then be inside that folder, after `..` and symbolic links are followed, and a relative path is read from it. A path outside it is refused. No file the run writes follows a link out of the folder: the PDF, and every TIFF page, are written by removing whatever link is at the name first and creating the file fresh, so a link inside the folder that points outside is replaced by a real file, and what it pointed to is not touched. See [AI assistants](docs/assistants.md#confine-the-server-to-a-folder) for the setting.

This is a guard on the arguments, not a sandbox, and it does not cover:

- someone else changing folders inside the root while the run works: the check is made before the run, so a folder swapped for a link in that time can still redirect the write;
- a hard link inside the root to a file outside it, which cannot be told apart from an ordinary file by its path, and is overwritten;
- the page itself: Chromium still runs its scripts, and the page can still load its own `file://` and network resources;
- an `http` or `https` address, or HTML markup, as input, which are still accepted;
- Ghostscript, when that engine is asked for, and anything else on the machine that the process can reach.

For a page you do not trust, run the server in a container, with the folder mounted and, if the page need not reach the network, `--network none`. See [Docker](docs/docker.md).

When a root is set, the paths in the report are real paths, with links resolved.

The server talks on standard input and output only. It opens no port and makes no network request of its own.

## Supported versions

The latest release gets fixes. Older ones do not.
