# The command line

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

The README has the options and the exit codes in one table. This page has what goes with them: what `--check` prints, the JSON report, and how the page size and the bleed are decided.

```sh
open-press <input.html|url> <output.pdf> [options]
```

## What `--check` prints

The example poster builds with `npm run example`. These are the lines the tool printed, without npm's own header:

```
No profile given, so a stand-in CMYK profile was used. Ask your printer for theirs and pass it with --profile.
Wrote examples/poster.pdf.
Profile: Stand-in CMYK profile, not for press (Marmalade Open Press)
Trim: 148 x 210 mm, bleed 3 mm
Vector colours converted: 27 (20 neutral, 0 from the colour table)
Images converted: 3
Lowest image resolution: 246 ppi at placed size (image 8, page 1)
Maximum total ink: 224%
Warning: the profile is a stand-in, not for press. Ask your printer for theirs and give it as the profile.
Warning: image 8 prints at 246 ppi, below 300.
RGB left: none
```

`--check` reports, in this order: the profile; the trim size and the bleed of the first page, in millimetres; how many colours and images were converted; the lowest resolution of any image at the size it is placed, in pixels per inch; the heaviest total ink; the warnings; what was left as it was; and how much RGB is left. There are five warnings. The stand-in profile is one. An image below 300 ppi is another, and the poster's photograph is one of those, because it is an example and not a commission. Type 3 fonts are the third: Chromium uses them for some fonts, colour emoji among them, and some printers refuse them. The fourth names every file the page asked for and did not get, such as an image that is not there: the page is printed all the same, with Chromium's broken-image mark in the hole. The fifth says that no page has any ink, which is what a page that failed to draw looks like. These last two are printed without `--check` as well, because the PDF looks finished either way. A warning is something to look at. Only RGB left sets the exit code.

The output is never the page itself: `open-press page.html page.html` is refused, because the PDF would replace the page.

The page size comes from the page's own CSS, `@page { size: ... }`, exactly. A page that names no size is printed on A5. See [Page size and bleed](#page-size-and-bleed).

`examples/back-cover.html` is a Marmalade back cover: the wordmark in the middle, a line of type underneath, and no `@page` rule, so it comes out on A5. The wordmark is an SVG and stays a vector, so it is as sharp at any size as the press can make it.

```sh
open-press examples/back-cover.html examples/back-cover.pdf --check
```

The example PDFs are in `examples/`, `poster-x1a.pdf` among them, all built with the stand-in profile.

Without `--profile` the tool uses the built-in `cmyk` profile as a stand-in, and it says so on every run. The printer's own profile is the one that counts. Ask for it, then pass it with `--profile`. The PDF says so too: its output intent is named `Stand-in CMYK profile, not for press (Marmalade Open Press)`, so a preflight that reads it will not take it for the printer's.

## The report as JSON

`--json` prints the report as one JSON object on standard output, for a script or an assistant to read. Everything else the tool says goes to the error stream, so standard output holds the JSON and nothing more. It works with or without `--check`, and the exit codes are as before: RGB left gives 1 only with `--check`.

```sh
open-press examples/poster.html examples/poster.pdf --bleed 3 --json
```

```json
{
  "tool": "Marmalade Open Press",
  "version": "1.4.0",
  "ok": true,
  "exitCode": 0,
  "format": "x4",
  "files": ["/home/you/open-press/examples/poster.pdf"],
  "profile": "Stand-in CMYK profile, not for press (Marmalade Open Press)",
  "standIn": true,
  "trim": { "width": 148, "height": 210 },
  "bleed": 3,
  "vectors": 27,
  "neutrals": 20,
  "tableHits": 0,
  "images": 3,
  "maxInk": 223.53,
  "lowestPpi": { "ppi": 246.2, "image": 8, "page": 1 },
  "type3Fonts": [],
  "missing": [],
  "left": [],
  "rgbLeft": [],
  "warnings": [
    {
      "code": "stand-in-profile",
      "message": "The profile is a stand-in, not for press. Ask your printer for theirs and give it as the profile."
    },
    { "code": "low-resolution", "message": "Image 8 prints at 246 ppi, below 300." }
  ],
  "export": null
}
```

The tool prints it with one value per line; it is folded here to save paper. Most fields are those of the library's report, described in [the library reference](library.md#the-report-of-convert). These are added:

| Field | Meaning |
|---|---|
| `tool`, `version` | What wrote the file. |
| `ok` | `true` when the run finished and nothing is left in RGB. |
| `exitCode` | The exit code of the run. |
| `format`, `files` | The format, and the files written, as absolute paths. |
| `rgbLeft` | What is still RGB, by name. Empty when all is well. |
| `missing` | The files the page asked for and did not get, as paths or addresses. Empty when all arrived. |
| `warnings` | Each warning as a `code` and a `message`. The codes are `stand-in-profile`, `blank`, `missing-files`, `low-resolution`, `type3-fonts` and `text-to-pixels`. |
| `export` | For `x1a`, `x3` and `tiff`, the report of the export: the `engine` that drew the pages (`native` or `ghostscript`), `ghostscript` (its version when it did the work, otherwise `null`), transparency, and what was flattened. `null` for `x4`. |

A run that fails prints `{ "tool": ..., "version": ..., "ok": false, "exitCode": 2, "error": "...", "code": "..." }`, so standard output is JSON either way. `error` is a sentence for a person. `code` is for a program: one of the [error codes](library.md#errors) when the tool explains the failure itself, and `null` when it has no code, so the field is always there. A script should read `code` and never match the words of `error`. [AI assistants](assistants.md) has the whole shape.

## The engine

`--format x1a`, `x3` and `tiff` are made by an engine, and `--engine` says which.

| Value | What it is |
|---|---|
| `native` | The default. Part of this tool: nothing else to install. It refuses a PDF feature it does not draw, with exit code 2, a line that names the feature and the page, and no file written. |
| `ghostscript` | Ghostscript, which you install yourself. It is how these formats were made up to version 1.2.0. |

```sh
open-press poster.html poster.pdf --profile printer.icc --format x1a
open-press poster.html poster.pdf --profile printer.icc --format x1a --engine ghostscript
```

The environment variable `OPEN_PRESS_ENGINE` sets the engine for runs that give no `--engine`; the flag wins. A value that is neither `native` nor `ghostscript` is refused, in the flag and in the variable. The variable is read only when an engine is needed, so a run that writes PDF/X-4 does not look at it. `--engine` goes with `--format x1a`, `x3` or `tiff` only, as `--dpi` does: PDF/X-4 uses no engine.

The tool never changes engine by itself. The two do not give the same pixels: see [Output formats](output-formats.md#the-two-engines).

Other environment variables: `OPEN_PRESS_GS` names the Ghostscript program when it is not `gs`, and `OPEN_PRESS_ROOT` confines the MCP server to a folder.

## Page size and bleed

The page size comes from the page's `@page` rule, and the PDF has exactly that size: `154mm 216mm` gives 436.535 x 612.283 pt, not the whole points that Chromium would round it to. Any size CSS allows will do: two lengths, one length for a square, or a name such as `A5` or `A4 landscape`, in mm, cm, Q, in, pc, pt or px. The rule can be in the page or in a stylesheet it links to.

A page that names no size is printed on ISO A5, 148 x 210 mm. With `--bleed 3` it is printed on A5 plus 3 mm on every side, 154 x 216 mm, and the trim box is A5 again. The page is laid out at that bigger size, so keep text inside the trim and let backgrounds run to the edge.

A page that names its own size keeps it, with or without `--bleed`. Its bleed is already part of that size, and `--bleed` only says how much of the edge is bleed, which is where the trim box goes. The poster names `154mm 216mm`, which is A5 with 3 mm all round.

Chromium draws the page from its top-left corner and does not scale it. It lays a page out in whole CSS pixels, a quarter of a millimetre each, and paints the page background (the background of `html` or `body`) only that far. The tool lays the same colour under the page out to its exact edge, so the background reaches every edge. A box drawn to the right or bottom edge, such as a `div` of `width: 100%`, can still stop up to about 0.1 mm short of it. With a bleed, that sliver is outside the trim and leaves with the offcut. A page without bleed is better given some. A background image on the page itself is not repeated under the edge, only its colour.
