# Output formats

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

The tool writes four formats. One is the house dish; the other three are for printers who still order from the old menu. This page says which to choose and what each file contains. The README has the options; this is the wine list.

## Which one to send

| The printer asks for | Use |
|---|---|
| "PDF/X-4", "a modern PDF/X", or nothing in particular | `--format x4` (the default) |
| "PDF/X-1a", "X-1a:2001", "flattened PDF", "no transparency" | `--format x1a` |
| "PDF/X-3", "X-3:2002" | `--format x3` |
| "TIFF", "CMYK images", "one file per page", a raster workflow | `--format tiff` |

None of them needs another program on the machine. If the printer accepts PDF/X-4, send PDF/X-4. Every other format is made from it and can only lose something on the way.

```sh
open-press poster.html poster.pdf --profile printer.icc --format x1a
open-press poster.html poster.tif --profile printer.icc --format tiff --dpi 600
```

## The two engines

Every format but `x4` is made from the finished PDF/X-4 by an engine. There are two, and you choose with `--engine`.

### The native engine

`--engine native` is the default. The engine is part of this package, written in JavaScript, and it starts no other program.

- For `x1a` and `x3` it rewrites the PDF/X-4 as PDF 1.3. A page without transparency keeps its text, its vectors and its images exactly as they were: the same operators and the same numbers, with only what PDF 1.3 does not know taken out. A page with transparency is drawn as one CMYK image.
- For `tiff` it draws every page.

It was written for the PDFs this tool writes, which is what Chromium prints, and it does not draw everything a PDF can hold. What it does not draw it refuses. The run stops with exit code 2 and the code `RASTER_UNSUPPORTED`, the message names the feature and the page, and no file is written:

```
Page 2: overprint is not supported by the native engine. Use Ghostscript for this file: --engine ghostscript on the command line, engine: 'ghostscript' in the library and the tool.
```

It never draws a guess, and it never switches to Ghostscript by itself: the two engines do not give the same pixels, and a file should not change with what happens to be installed. [Limits](limits.md#the-native-engine) lists what is refused.

### Ghostscript

`--engine ghostscript` hands the PDF/X-4 to Ghostscript. This is how every version up to 1.2.0 made these formats, and with this option the files are made the same way as then.

Ghostscript is a separate program with its own licence, the AGPL, and it is not part of this package. Install it with `brew install ghostscript` on macOS or `apt install ghostscript` on Debian and Ubuntu. When it is asked for and not found, the run stops with exit code 2 and a line that says how to install it. If your Ghostscript goes by another name, such as `gswin64c` on Windows, give that name in the environment variable `OPEN_PRESS_GS`.

The tool is tested with Ghostscript 10.06 and 10.08.1. Use the newer one: it carries security fixes. Older versions may flatten differently, and some may fail: Ubuntu 24.04's own package, Ghostscript 10.02.1, stops `--format x1a` with a rangecheck error. [Docker](docker.md) builds 10.08.1 for that reason.

The environment variable `OPEN_PRESS_ENGINE` sets the engine for every run that gives no `--engine`: `OPEN_PRESS_ENGINE=ghostscript` brings back the old default. The flag wins over the variable.

### What differs between them

The inks are the same with both: a grey that was on the black plate alone is still there, and the output profile is embedded, not applied. The files are not the same, and the pixels are not identical.

| | Native engine | Ghostscript |
|---|---|---|
| A page without transparency, in `x1a` and `x3` | Kept as it was, number for number. | Rewritten by `pdfwrite`. An ink can move by up to a tenth of a percent through rounding. |
| A page with transparency, in `x1a` and `x3` | One CMYK image of the whole page. | One image of the whole page. |
| The edges of letters, where a page is drawn | Each pixel gets the share of it the letter covers, from the exact outline. | Smoothed on a grid of 4 by 4 points per pixel. |
| The edges of shapes | Not smoothed. | Not smoothed. |
| A photograph drawn smaller or larger than it is | Filtered: the mean of the pixels under each dot when smaller, a soft step between pixels when larger. | Mostly the nearest pixel. |
| TIFF compression | Deflate. | LZW. |
| The Software tag of a TIFF | This tool. | This tool, with Ghostscript and its version. |
| RGB left in the PDF/X-4 | Refused: the engine converts no colour. | Converted through the profile. |
| A PDF feature the engine does not know | Refused, by name and page. | Ghostscript draws nearly everything. |

So text and photographs drawn by one engine do not match the other pixel for pixel. Compare proofs made with the same engine, and keep to one engine for a job.

The tool makes the PDF/X-4 first, exactly as it always did. The trim box, the bleed box, the title and the output profile of a PDF/X-1a or PDF/X-3 are written by this tool whichever engine did the work.

In this kitchen `x1a` and `x3` are the same dish under two names. PDF/X-3 would allow colours that carry their own profiles. Everything here is already plain CMYK, so the only difference is the label the file wears.

## PDF/X-4 (`x4`)

The format of record. `convert` writes it directly, with pdf-lib, and nothing else needs to be installed.

- PDF 1.6. Transparency is allowed and is left alone, so a CSS `opacity` or `box-shadow` survives as it was drawn.
- Every colour is CMYK. Greys and black are on the black plate alone, plus the underlay if you asked for one.
- One output intent, `GTS_PDFX`, with the printer's ICC profile embedded and its name as the output condition.
- An XMP packet that says `PDF/X-4`, matching the Info dictionary, plus a trailer ID and `Trapped` set to `False`.
- On every page a `BleedBox` equal to the page, and a `TrimBox` inset by `--bleed` on every side.
- The title, creator and creation date of the page are kept.

## PDF/X-1a:2001 (`x1a`)

The oldest dish still served, and the one most print shops will accept without asking questions.

- PDF 1.3, CMYK only, no transparency. The engine rewrites the PDF/X-4 and flattens it.
- The CMYK values go through unchanged. A black that was on the black plate stays there. With the native engine a page that is not flattened keeps its numbers exactly; with Ghostscript (`pdfwrite`, `-dPDFX=1`, the same profile on both sides) they may move by up to a tenth of a percent through rounding.
- Images are kept lossless (Flate) and are not resampled.
- With the native engine, a colour that named the output profile (an ICC-based space of four inks, or of one) is written as plain DeviceCMYK or DeviceGray with the same numbers, because PDF/X-1a allows nothing else.
- The tool then writes what the standard asks for: the trim and bleed boxes, the output intent with the profile, the title and dates, a trailer ID, and the Info keys `GTS_PDFXVersion` (`PDF/X-1:2001`) and `GTS_PDFXConformance` (`PDF/X-1a:2001`). There is no XMP packet, which the standard does not ask for.
- Links are removed from `x1a` and `x3`, because a link is a printable annotation in the trim area, and those standards refuse one there.

## PDF/X-3:2002 (`x3`)

The same file as `x1a` with a different label: `GTS_PDFXVersion` is `PDF/X-3:2002` and there is no conformance key. PDF/X-3 would permit colours tagged with their own ICC profiles, but everything this tool writes is already plain CMYK, so there is nothing to tag. Choose it when the printer's preflight profile says X-3.

## CMYK TIFF (`tiff`)

For raster workflows and printers who want pictures, not PDFs.

- One file per page. The output name ends in `.tif`, and the pages are written as `name-1.tif`, `name-2.tif` and so on, even for one page.
- Four inks, 8 bits each, the output profile embedded, drawn at `--dpi` (300 by default). The native engine compresses with Deflate, which libtiff, Photoshop and current RIPs read; Ghostscript's `tiff32nc` device compresses with LZW. If a workflow is old enough to refuse Deflate, use `--engine ghostscript`.
- The pixels are the inks of the PDF. The profile says what they mean; nothing is converted through it on the way.
- A TIFF is pixels by nature, text included, so choose the resolution with `--dpi`.
- The edges of letters are smoothed. The edges of shapes are not, because smoothing leaves a pale seam where two shapes meet, and a press prints that seam faithfully.
- The page is the whole page including bleed. A TIFF has no trim box, so tell the printer the trim size.
- Each page names this tool in its Software tag. With Ghostscript the tag names Ghostscript and its version next to it, and the pixels and the profile are as Ghostscript wrote them.
- A very large page, above 40 million pixels (a little more than A2 at 300 dpi), is drawn by the native engine in bands and written as several strips, so that it is never held whole in memory. The pixels are the same as if it had been drawn whole.

## Transparency, and what flattening costs

PDF 1.3 cannot carry transparency, so `x1a` and `x3` must flatten it. CSS makes transparency more often than people expect: an `opacity` below 1, an `rgba()` colour, a `box-shadow`, a `mix-blend-mode`. In the PDF these become opacity, blend modes, soft masks and transparency groups, and the report names them by those four kinds. Neither engine is subtle about flattening.

Here is the limit, said plainly. **A page that uses transparency anywhere becomes one picture of itself.** Not the shadow alone, and not the corner with the veil: the whole page, text included, at 300 dots per inch unless `--dpi` says otherwise. The letters on that page are no longer letters. They are pixels with hard edges, they cannot be selected, and at 300 dots per inch small type looks as if it had been faxed. A page that uses no transparency is left as it was, with its text and its vectors. The decision is made page by page, and one drop shadow is enough to condemn a page.

So, in order of preference:

1. Send PDF/X-4 if the printer takes it. Nothing is flattened.
2. Keep transparency off the pages that carry small text. A solid tint does the work of an `opacity`, and a border the work of a shadow.
3. If a page must be flattened, raise `--dpi` to 600. The file grows and the letters recover most of their dignity.

`--check` says what happened, page by page:

```
Format: PDF/X-1a:2001, written by Marmalade Open Press
Transparency: page 2 (opacity, transparency group)
Flattened to pixels at 300 dpi: page 2 (100% of the page)
Text turned to pixels: page 2
```

The example poster uses no transparency, so its PDF/X-1a keeps every letter. `npm run example:x1a` builds it, and ends with these lines:

```
Format: PDF/X-1a:2001, written by Marmalade Open Press
Transparency: none
Flattened to pixels: none
```

With `--engine ghostscript` the first line ends `written by Ghostscript 10.08.1`, with the version on your machine.

`findTransparency(pdf)` gives the same list of pages from the library, before you choose; see [the library reference](library.md#findtransparency).

Text turned to pixels is a warning and not a failure. The exit code stays 0, and without `--check` one line on the error stream mentions it. RGB left in the file is still the only thing that makes `--check` exit with 1.

If the PDF/X-4 had RGB left in it, the native engine refuses `x1a`, `x3` and `tiff`: these formats allow no RGB, and the engine converts no colour. Mend the page so that nothing is left in RGB, or use `--engine ghostscript`. Ghostscript converts what is left through the profile, without the rules for greys and blacks, and it may come out as a small image; the exit code is then still 1 with `--check`, because the rules were not applied to it.

Both engines look for transparency in the same place: in what a page's resources name, whether or not the page ends up painting with it. So both flatten the same pages. One thing a page names is not counted: a transparency group that changes nothing. Chromium wraps parts of a page in groups, and after one `mix-blend-mode` it does so on every later page, also on pages where nothing is transparent. Such a group, with no colour space of its own and not a knockout group, on a page with no opacity, blend mode or soft mask, prints the same as no group, so the page keeps its text. Ghostscript would flatten it, so it is given the page without the group. With the native engine the image of a flattened page covers the whole page. With Ghostscript the share of the page is measured from the size of the image Ghostscript wrote; that was measured with Ghostscript 10.06.0, and another version may flatten differently. The report describes what is in the file, not what was hoped for.

Which CSS produces which PDF construct is Chromium's decision and can change between versions. The report describes the file, not the stylesheet.

## What none of the formats are

A certificate. The files are PDF/X in structure, and the tests check the structure, but conformance is decided by the printer's preflight (Acrobat Preflight, callas pdfToolbox, PitStop and their peers). If a preflight complains, please open an issue with its report.
