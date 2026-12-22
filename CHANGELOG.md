# Changelog

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

## 1.4.1

Newer parts, for their security fixes. The output does not move: the example PDFs, drawn again, have the same inks in every pixel at 300 dpi.

- Playwright 1.66.1, which brings Chromium 161 in place of 158. After the update, run `npx playwright install chromium` once.
- sharp 0.35.6: fixes for memory leaks, and for an ICC profile that could be damaged when it is kept in an image.
- The `Dockerfile` builds Ghostscript 10.08.1 in place of 10.06.0. Releases before 10.08.0 have published flaws, among them ways around `-dSAFER`. Ghostscript is still used only with `--engine ghostscript`. If you use your own, update it too.
- SECURITY.md says that Chromium runs with its own sandbox switched off, which only the Docker page said before.
- For maintainers: a release no longer waits for a macOS machine that GitHub may not find, the GitHub actions are up to date, and TypeScript is 7.1.2.

## 1.4.0

Found by installing 1.3.0 from npm as a stranger would, and printing hostile pages with both engines.

- The output can no longer be the page itself. `open-press page.html page.html` wrote the PDF over the HTML and said all was well; it is now refused before anything is drawn (exit code 2, `INVALID_OPTION`), through a link too, and in the MCP tool.
- PDF/X-1a and PDF/X-3: one `mix-blend-mode` no longer flattens the whole document. Chromium then wraps the later pages in transparency groups that change nothing, and both engines took those pages for transparency: their text became pixels although nothing on them was transparent. A group with no colour space of its own, not a knockout group, on a page with no opacity, blend mode or soft mask, is no longer counted: `findTransparency` and the report leave it out, the native engine keeps the page as it was, and Ghostscript is given the page without the group so that it does the same. This changes the output of such documents: pages that were one image keep their text and vectors. Pages that paint with transparency are flattened as before.
- A file the page asks for and does not get is reported. A missing image was printed as Chromium's broken-image mark with no word about it. There is a new warning, `missing-files`, that names each address; it is printed without `--check` too. The JSON report gains `missing`, the list of addresses, and `render` gains the option `onMissing`.
- A document with no ink on any page gets the warning `blank`, also without `--check`. A page that fails to draw (an unclosed `<title>` is enough) used to give a white PDF and no word.
- A size on `@page :first` or on a named page is kept, as the docs said. The A5 that a page without a size is printed on was added as the last rule, and Chromium lets the last rule win, so it replaced those sizes. It is now added first. A rule that sets only the orientation still gets the size and the bleed.
- `convert` refuses a PDF that already names a PDF/X output profile (`INVALID_PDF`). A second pass found nothing to convert and still replaced the output profile and the trim box, so a file made with the printer's profile and a bleed came back labelled with the stand-in and no bleed.
- The message for a missing Ghostscript no longer says that x1a, x3 and tiff need it: only the engine `ghostscript` does.
- The docs are in the npm package, so the links of the README work in `node_modules` as well.

## 1.3.0

PDF/X-1a, PDF/X-3 and TIFF without Ghostscript. This changes what these three formats come out as, so read on before you send one to a printer who has seen the old ones.

What changed:

- `--format x1a`, `x3` and `tiff` are now made by an engine that is part of this tool, the native engine. Nothing else has to be installed, and no other program is started. Ghostscript is no longer looked for, and a machine without it writes every format.
- `--engine <native|ghostscript>` chooses the engine. `native` is the default. The library has the same option, `exportAs(pdf, format, { engine })`, and the MCP tool the same argument, `engine`. The environment variable `OPEN_PRESS_ENGINE` sets the default for runs that give none; the flag and the option win. A value that is not an engine is refused, and `--engine` with PDF/X-4 is refused as `--dpi` is.
- The native engine draws what Chromium prints. A PDF feature it does not draw is refused: exit code 2, the new error code `RASTER_UNSUPPORTED`, and one line that names the feature, the page and the way out, such as `Page 2: overprint is not supported by the native engine. Use Ghostscript for this file: --engine ghostscript on the command line, engine: 'ghostscript' in the library and the tool.` Nothing is written for that run. The tool never changes engine by itself. `docs/limits.md` lists what is refused.
- The report says who did the work. `--check` prints `written by Marmalade Open Press` or `drawn by Marmalade Open Press` for the native engine, and `Ghostscript` with its version, as before, for Ghostscript. The JSON report and the report of `exportAs` gain `export.engine`, `native` or `ghostscript`. `export.ghostscript` is still there: the version when Ghostscript did the work, and now `null` when it did not.
- A page of more than 40 million pixels, a little more than A2 at 300 dpi, is drawn in bands and never held whole.
- The engine includes an interpreter for the TrueType instruction set (`src/raster/hinting.js`). A font whose program uses an instruction the interpreter does not run is drawn from its exact outline; a glyph whose own program fails is drawn from its exact outline alone.

To get the old behaviour:

- Add `--engine ghostscript`, or `engine: 'ghostscript'` in the library and the MCP tool, or set `OPEN_PRESS_ENGINE=ghostscript` once. Ghostscript must then be installed, as before. That path is the code of 1.2.0, unchanged: the same arguments to Ghostscript, the same messages, `GHOSTSCRIPT_MISSING` when it is not there.

What is different in the files of the default engine:

- PDF/X-1a and PDF/X-3: a page without transparency keeps its content exactly as the PDF/X-4 had it, number for number. Ghostscript rewrote it, and an ink could move by a tenth of a percent. In PDF/X-1a a colour that named the output profile is written as plain DeviceCMYK or DeviceGray with the same numbers. A page with transparency is still one CMYK image of the whole page, text included.
- The pixels of a drawn page are not those of Ghostscript, but text is drawn its way. Text in TrueType fonts is fitted to the pixel grid by the fonts' own instructions, as Ghostscript does, so stems have the same whole-pixel widths and letters sit on the same pixels (a letter's origin is rounded to 1/256 of a pixel, then to the nearest whole pixel, as Ghostscript does); the edges are filled with exact coverage, so they can still differ by a level or two. The glyphs of Type 3 fonts (the outline of stroked text, some bold and system fonts) are drawn in cells as Ghostscript does, so that thin outlines keep their ink. A photograph drawn smaller or larger than it is, is filtered, where Ghostscript mostly took the nearest pixel. Shapes are not smoothed, as before, and the engine follows Ghostscript's rules for which pixels a fill, a line, a curve and the edge of an image paint, measured on Ghostscript's own pages. The inks are the same: black stays on the black plate, and the profile is embedded, not applied.
- Where Ghostscript departs from the PDF, the engine follows the PDF. A line of text too long for a box with `overflow: hidden` is cut at the box, last letter included, where Ghostscript draws that letter whole. A repeating gradient with hard stops has all its stripes. An image in a repeated background sits where the PDF puts it, not one pixel up and to the left. `docs/limits.md` has the list.
- On pages that were not used to tune the engine, text still differs from Ghostscript's in places: a font that carries no instructions is drawn from its exact outline, and in a font that has them a letter here and there has an edge one pixel away. `docs/limits.md` says what was measured.
- TIFF pages are compressed with Deflate, not LZW, and their Software tag names this tool alone.
- If RGB is left in the PDF/X-4, the native engine refuses the three formats, where Ghostscript converted what was left through the profile.
- PDF/X-4 is as it was: no ink, box or PDF/X key has moved.

Around the code:

- The engine is in `src/raster/`, `src/flattennative.js` and `src/rasterisenative.js`, written from the public specifications of PDF, TIFF, JPEG and TrueType. The three dependencies are as they were.
- The CI row without Ghostscript now makes and checks the three formats. The Docker image keeps its Ghostscript, for `--engine ghostscript`, and its workflow runs the poster with both engines.
- `examples/poster-x1a.pdf` is made by the native engine.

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
