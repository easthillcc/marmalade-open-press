# AI assistants

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

An assistant can run the press for you. There are three ways in, and they give the same file: an MCP server with one tool, a skill that teaches an assistant the command line, and `--json`, which any script can read. This page has the details and the lines to add each client.

## The MCP server

`open-press mcp` starts a Model Context Protocol server on standard input and output. A client starts it by itself, with this command:

```sh
npx -y marmalade-open-press@latest mcp
```

It speaks protocol version 2025-06-18, and the two before it. Standard output carries the protocol and nothing else. It has no dependency beyond those the tool already had.

Chromium has to be on the machine, as for the command line. Install it once:

```sh
npx -y -p marmalade-open-press@latest playwright install chromium
```

### Add it to your client

Every line names `@latest`, so that `npx` takes the newest version, not one it keeps from an earlier run.

Claude Code:

```sh
claude mcp add open-press -- npx -y marmalade-open-press@latest mcp
```

Codex:

```sh
codex mcp add open-press -- npx -y marmalade-open-press@latest mcp
```

Claude Desktop, and any other client that reads an `mcpServers` block:

```json
{
  "mcpServers": {
    "open-press": {
      "command": "npx",
      "args": ["-y", "marmalade-open-press@latest", "mcp"]
    }
  }
}
```

If the client says it cannot find `npx`, give its full path (the output of `which npx`) as `command`. Only for the engine `ghostscript`, add `"env": { "PATH": "..." }` with the folder that holds `gs`.

Gemini CLI reads the same block from `~/.gemini/settings.json`, or from `.gemini/settings.json` in a project.

In Claude Code the server is yours alone, in the project you add it from: `claude mcp add` keeps it in `~/.claude.json`, under that project. With `--scope user` before the name it is there in every project. With `--scope project` it is written to `.mcp.json` in the project, to share with the people who work on it, and Claude Code asks each of them once to approve it.

Codex keeps the server in `~/.codex/config.toml`, for every project, whatever folder you add it from. `codex mcp list` then shows it as `enabled`: it is set up, not yet started.

Then ask for the file in your own words, such as "make a print-ready PDF of flyer.html with 3 mm of bleed and printer.icc".

### The tool: `html_to_print_pdf`

| Argument | Type | What it is |
|---|---|---|
| `input` | string, required | The path of an HTML file, an http or https URL, or HTML markup, which is a string that starts with `<`. Markup has no folder of its own, so its images and stylesheets need absolute URLs or `data:` URIs. |
| `output` | string, required | Where to write the file. An absolute path, or one relative to the folder the server runs in. With `tiff`, a `.tif` name. A file already there is replaced. |
| `profile` | string | The path of the printer's CMYK ICC profile. Without it a stand-in is used, and the report says so. |
| `underlay` | three numbers | Percentages of cyan, magenta and yellow under every grey and black, such as `[3, 2, 2]`. |
| `colours` | string | A colour table: the preset `classic`, or the path of a JSON file. |
| `bleed` | number | The bleed in millimetres on every side. |
| `format` | `x4`, `x1a`, `x3` or `tiff` | The output format. Default `x4`. |
| `dpi` | number, 72 to 2400 | The resolution of TIFF pages and of flattened pages. Default 300. |
| `engine` | `native` or `ghostscript` | What makes `x1a`, `x3` and `tiff`. Default `native`, which needs nothing else. `ghostscript` is for a run that failed with the code `RASTER_UNSUPPORTED`, and needs Ghostscript on the machine. Not used with `x4`. |

These are the options of the command line under the same names, and they are checked by the same code.

The result is the JSON report below, twice: as text, and as `structuredContent` for clients that read it. The tool always checks for RGB, so the result is marked `isError` when the run fails or when anything is left in RGB. An error is a result the assistant can read and act on. The server does not stop. A failed result has a `code` as well as an `error`; see below.

## The JSON report

`--json` prints one JSON object on standard output. Every other line goes to the error stream. The MCP tool returns the same object.

```sh
open-press poster.html poster.pdf --profile printer.icc --bleed 3 --json --check
```

| Field | Meaning |
|---|---|
| `tool`, `version` | `Marmalade Open Press` and the version that wrote the file. |
| `ok` | `true` when the run finished and nothing is left in RGB. |
| `exitCode` | The exit code of the run: `0`, `1` with `--check` when RGB is left, or `2` when the run failed. |
| `format` | `x4`, `x1a`, `x3` or `tiff`. |
| `files` | The files written, as absolute paths. One PDF, or one TIFF per page. |
| `profile`, `standIn` | The name of the output profile, and `true` when it is the stand-in. |
| `trim`, `bleed` | The finished size of the first page as `{ width, height }`, and the bleed, in millimetres. |
| `vectors`, `neutrals`, `tableHits` | Vector colours converted; of those, greys, black and white; of those, colours from the colour table. |
| `images` | Images converted. |
| `maxInk` | The heaviest total ink met, in percent. |
| `lowestPpi` | The image with the lowest resolution at its placed size, as `{ ppi, image, page }`, or `null` when no image is drawn. |
| `type3Fonts` | The names of the Type 3 fonts. |
| `missing` | The files the page asked for and did not get, as paths or addresses. Empty when all arrived. |
| `left` | Everything left as it was. Each item has `what` and `rgb`. |
| `rgbLeft` | The `what` of every item that is still RGB. Empty when all is well. |
| `warnings` | A list of `{ code, message }`. A warning never changes `ok` or the exit code. |
| `export` | For `x1a`, `x3` and `tiff`: `format`, `pages`, `dpi`, `engine` (`native` or `ghostscript`), `ghostscript` (its version when it did the work, otherwise `null`), `transparency` and `pixels`, as the library's `exportAs` reports them. `null` for `x4`. |

Sizes are rounded to a thousandth of a millimetre, ink to a hundredth of a percent and resolution to a tenth of a ppi. The other values are those of the library's reports.

The warning codes do not change from one version to the next. The messages may be reworded.

| Code | Meaning |
|---|---|
| `stand-in-profile` | No profile was given. The file is a trial, not for press. |
| `blank` | No page has any ink. The page probably failed to draw. |
| `missing-files` | The page asked for files it did not get, listed in `missing`. An image, a font or a style may be missing in print. |
| `low-resolution` | An image prints below 300 ppi at the size it is placed. |
| `type3-fonts` | The file has Type 3 fonts, which some printers refuse. |
| `text-to-pixels` | With `x1a` or `x3`, a page that uses transparency became one picture, text included. |

A run that fails prints a shorter object, with exit code 2:

```json
{
  "tool": "Marmalade Open Press",
  "version": "1.4.0",
  "ok": false,
  "exitCode": 2,
  "error": "Cannot read no-such-page.html.",
  "code": "INPUT_NOT_FOUND"
}
```

`error` is a sentence for a person, and may be reworded. `code` is for a program, and does not change from one version to the next: it is one of the [error codes](library.md#errors), or `null` when the failure has none. The field is always there. The MCP result of a failed call has it too.

`--version` and `--help` print what they always did.

## The skill

`skills/open-press/SKILL.md` is an Agent Skill: a short manual an assistant reads when the subject comes up. It says when to use the tool, how to run it through `npx`, how to read the report, and how to mend what the report finds. It is in the repository and in the npm package. These lines copy it into place from the npm package, with no clone and nothing installed:

```sh
cd "$(mktemp -d)"
tar -xzf "$(npm pack --silent marmalade-open-press@latest)"
mkdir -p ~/.claude/skills ~/.codex/skills
cp -R package/skills/open-press ~/.claude/skills/
cp -R package/skills/open-press ~/.codex/skills/
```

The first `cp` is for Claude Code and the second for Codex, which reads `~/.agents/skills` as well. Where the package is installed, the folder is at `node_modules/marmalade-open-press/skills/open-press`, and in a clone at `skills/open-press`.

Claude Code reads skills from `~/.claude/skills`, and from `.claude/skills` in a project. Codex reads them from `~/.codex/skills`, and from `~/.agents/skills` as well. Both were checked on Claude Code 2.1 and Codex 0.163.

## A note for your project

For an assistant that reads `AGENTS.md` or `CLAUDE.md`, these lines are enough:

```markdown
## Print files

To make a file for a commercial printer from HTML, use Marmalade Open Press (https://github.com/easthillcc/marmalade-open-press):

    npx -y marmalade-open-press@latest <page.html|url> <out.pdf> --profile <printer.icc> --bleed 3 --json --check

- Standard output is one JSON object. Exit code 0: done. 1: RGB is left in the file, listed in `rgbLeft`. 2: the run failed, `error` says why and `code` names the kind of failure.
- Read `warnings` to the person. Without `--profile` the file is a trial made with a stand-in profile, not for press.
- For PDF/X-1a add `--format x1a`. A page that uses transparency then becomes one picture, text included.
```

## What the server may touch

The server does what the command line does, for whoever is asking. It opens the page it is given in Chromium and runs its scripts, it reads the profile and the colour table it is given, and it writes the output where it is told, over a file that is already there. By default it has no folder it is confined to. Give it to an assistant you would let run the command line, and see [SECURITY.md](../SECURITY.md#the-mcp-server).

## Confine the server to a folder

Set `OPEN_PRESS_ROOT` to a folder, and the files that the tool's arguments name must be inside it. Put it in the `env` of the server's block:

```json
{
  "mcpServers": {
    "open-press": {
      "command": "npx",
      "args": ["-y", "marmalade-open-press@latest", "mcp"],
      "env": { "OPEN_PRESS_ROOT": "/Users/you/print-jobs" }
    }
  }
}
```

With a root set:

- `output`, `profile`, a `colours` path, and an `input` that is a file path or a `file://` URL must resolve inside the folder. `..` and symbolic links are followed first, so a link that points out of the folder does not get a file out of it. A link that points nowhere is refused. The files the run writes, the PDF and every TIFF page, are never written through a link: a link at the name is removed and a real file is created in its place.
- A relative path is read from the folder, not from where the server was started.
- A preset such as `classic` is always accepted.
- An `http` or `https` address and HTML markup as `input` are still allowed. The folder confines files, not the network.
- A path outside the folder gives a failed result with the code `OUTSIDE_ROOT`. A root that is not a folder that exists gives `INVALID_OPTION`.
- The report shows real paths, with links resolved, in `files`.

This is a guard on the arguments, not a sandbox. The check is made before the run, so someone else changing folders inside the root while the run works can still redirect it. A hard link inside the root to a file outside it cannot be told apart by its path, and is overwritten. The page that is drawn can still load its own `file://` and network resources, and its scripts still run. To confine the page as well, run the server in a container; see [Docker](docker.md).
