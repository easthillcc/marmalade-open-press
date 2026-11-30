# Changelog

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

## 1.2.0

For those who build on it: types, error codes, a room for the assistant, and a kitchen in a box.

Library:

- The package ships TypeScript declarations, so `render`, `convert`, `exportAs`, `loadColourTable` and `findTransparency` have real types. They are written from the JSDoc when the package is published. The code that runs is still the plain JavaScript in `src/`.
- `import { convert } from 'marmalade-open-press/convert'` is a second way in: the colour step without the render layer.
- Playwright is loaded only when a page has to be drawn. A program that only calls `convert` no longer loads it.
- `render` has three new options. `timeout` is the time the page has to load, in milliseconds: `30000` by default, `0` for no limit. `waitUntil` is `'load'`, `'domcontentloaded'` or `'networkidle'`, which is the default, as before. `browser` is a Playwright browser you launched yourself: `render` opens its own page in it and never closes it, so one Chromium can print many PDFs.
- The `profile` option of `convert` also takes the ICC profile's bytes, a `Buffer` or a `Uint8Array`, for a profile that came over the network. The bytes are kept in a temporary file only while the conversion runs. The inks are the same as for the same profile given as a path.
- Every failure the tool explains is an `OpenPressError` with a stable `code`, such as `GHOSTSCRIPT_MISSING` or `INVALID_PROFILE`, so a program need not match the message. `OpenPressError` and `ERROR_CODES` are exported. The messages are as they were, but the error's name is now `OpenPressError`, not `Error`, which shows where an error is printed whole.
- A page that is too slow to load fails with one plain sentence, `The page did not finish loading within 30000 ms.`, and the code `PAGE_TIMEOUT`, in place of Playwright's own lines.

Command line and assistants:

- The `--json` object of a failed run, and the MCP result, gain a `code` field. It is `null` when the failure has no code. No field has changed or gone, and the exit codes are as before.
- The MCP server can be confined to one folder. Set `OPEN_PRESS_ROOT`, and `html_to_print_pdf` refuses an output, an input file, a profile or a colour table that resolves outside it, through `..` or a symbolic link. Relative paths are then read from that folder, and the report gives real paths. No file the run writes follows a link out of the folder, TIFF pages included. It guards the tool's arguments and is not a sandbox: SECURITY.md says what it does not cover. Without the variable, nothing changes.
- The description of the MCP tool says what the tool does and nothing more.

Around the code:

- A `Dockerfile`, with Chromium from Playwright's own image and Ghostscript 10.06.0 inside, so that the output does not depend on the machine. You build the image yourself; it is not published. See `docs/docker.md`.
- The README is shorter. What it held is now in `docs/`: the command line, the library, colour, limits, and a roadmap that says where the project stands and what is not proven yet.
- Ghostscript 10.02.1, which Ubuntu 24.04 carries, fails on `--format x1a`. 10.06 is the version everything is tested with, and the docs say so.
- Releases go through one workflow: it checks the tag, runs the tests, publishes to npm with provenance and then to the MCP Registry. Every action is pinned to a commit, and Dependabot proposes updates each week. The tests also run on Windows, as an experiment that cannot fail the build.
- TypeScript is the one development dependency. It writes the declarations and is never loaded when the tool runs. The three dependencies are as they were.
- The files it writes are as they were: no ink, box or PDF/X key has moved.

## 1.1.0

For those who print with an assistant at their elbow.

- `--json` prints the whole report as one JSON object on standard output, with or without `--check`. The lines for a person move to the error stream. A run that fails prints a JSON object too, with its `error`. The exit codes are as before.
- The JSON adds to the report: `ok`, `exitCode`, `format`, `files` as absolute paths, `rgbLeft`, and `warnings` as a code and a message each. The codes are `stand-in-profile`, `low-resolution`, `type3-fonts` and `text-to-pixels`.
- `open-press mcp` is a Model Context Protocol server on standard input and output, with one tool, `html_to_print_pdf`. It takes the options of the command line and returns the JSON report. It is written on Node's own modules, so the package has no new dependency.
- `skills/open-press` is an Agent Skill for an assistant that uses the command line: when to use the tool, how to run it with `npx`, how to read the report and how to mend what it finds. It is in the npm package, and the README has the lines that copy it into place from there, with no clone and nothing installed.
- `server.json`, and `mcpName` in package.json, describe the server for the MCP Registry.
- When Chromium is not installed, one plain line says so and how to install it, in place of Playwright's box. The exit code is 2, as before.
- README: "Use it with an AI assistant", with the lines for Claude Code, Codex, Claude Desktop and Gemini CLI, and "The report as JSON". New page: `docs/assistants.md`. Two recipes.
- Repeating linear and radial gradients, conic gradients, and SVG gradients that repeat or reflect are converted to CMYK. They were left in RGB. Chromium writes them as small PostScript programs: each colour stop now goes through the same rules as any other colour, and the ink between two stops is interpolated, as for a linear gradient.
- A shading still left in RGB is reported with its shading type and function type, and why, such as `shading of type 2, function of type 0: sampled functions are not converted`.
- Apart from those gradients, the files it writes are as they were: no ink, box or PDF/X key has moved.

## 1.0.1

Other output formats, for printers who ask for something older than PDF/X-4.

- `--format x1a` writes PDF/X-1a:2001 and `--format x3` writes PDF/X-3:2002. Both are PDF 1.3, with transparency flattened.
- `--format tiff` writes one CMYK TIFF per page, with the output profile embedded.
- `--dpi` sets the resolution of TIFF pages and of flattened pages. The default is 300.
- These three formats need Ghostscript on the machine. PDF/X-4 is still the default, needs nothing more, and is written as before.
- With `--check`, the report says which pages use transparency, which pages were flattened to pixels, and where text became pixels.
- Library: `exportAs`, `findTransparency` and `FORMATS`.
- Known limit: for PDF/X-1a and PDF/X-3, a page that uses transparency becomes one image, text included. Pages without transparency keep their text and vectors.

Fixes from a first run by someone who reads page boxes for a living:

- The PDF has the exact page size the CSS asks for. Chromium rounds a page size to whole points, so a page of 154 mm came out 154.18 mm wide, and the trim box was off with it. The media box is now set to the size asked for. The content is moved, never scaled, so it keeps its place from the top-left corner, which is where Chromium draws it from.
- The page background reaches the edge of the exact page. Chromium paints it only as far as a whole number of CSS pixels, which left an unprinted strip of up to 0.13 mm on the right or bottom; the same colour is now laid under the page out to its edge.
- A page that names no size is ISO A5 exactly, 419.528 x 595.276 pt. It was 420 x 595.92.
- With `--bleed`, a page that names no size is printed on A5 plus the bleed on every side, and trims to A5. A page with its own size keeps it, as before: its bleed is already part of it.
- `--check` gives the trim size and the bleed in millimetres, and the lowest image resolution at placed size. It warns of an image below 300 ppi, of Type 3 fonts, which some printers refuse, and of the stand-in profile. Warnings never change the exit code.
- Without `--profile`, the output intent names its profile as a stand-in, not for press.
- A shadow is no longer RGB left. Chromium draws a `box-shadow` or a `text-shadow` through a luminosity soft mask. Its colours and images now become greys of the same luminosity, so the shadow is exactly as dark as it was, and `--check` exits with 0.
- An unknown option gets one plain line and exit code 2, not Node's message followed by the whole help. A negative `--bleed` or `--underlay` reaches the check that explains it.
- `package-lock.json` carries the package's own name and version.
- The Type 3 warning names the font, such as CAAAAA+AppleColorEmoji, from its descriptor when the font has no other name.
- Library: `render(input, { bleed })`. The report of `convert` has `trim`, `bleed`, `lowestPpi` and `type3Fonts`.

Attribution and packaging:

- A page drawn by `render` names Open Press as its Creator, next to Chromium: `Marmalade Open Press <version>, with Chromium`. `convert` copies the Creator into the XMP as `xmp:CreatorTool`. A PDF given to `convert` keeps its own Creator.
- A TIFF page names Open Press in its Software tag, next to Ghostscript: `Marmalade Open Press <version> (https://marmalade.family), with Ghostscript <version>`. The pixels and the profile are as they were.
- `--help` ends with who made the tool and where to send issues.
- Every source file carries SPDX licence lines under its header.
- NOTICE and CHANGELOG.md are in the npm package. package.json has `bugs`, and more keywords.
- README: the opening says what the tool is, a short account of why Marmalade made it, what the tool writes into the files it makes, and the Ghostscript version everything was tested with, 10.06.

## 0.1.0

The first version.

- An HTML page becomes a print-ready CMYK PDF/X-4, drawn by Chromium and converted through the printer's ICC profile.
- Greys and blacks go to the black plate alone, with an underlay of cyan, magenta and yellow if asked for.
- A colour table gives exact inks to chosen colours.
- `--bleed` sets the trim box. `--check` reports what was converted, and exits with 1 if RGB is left.
- Library: `render`, `convert` and `loadColourTable`.
