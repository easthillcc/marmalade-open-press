# Output formats

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

The tool writes four formats. One is the house dish; the other three are for printers who still order from the old menu. This page says which to choose and what each file contains. The README has the options; this is the wine list.

## Which one to send

| The printer asks for | Use | Needs Ghostscript |
|---|---|---|
| "PDF/X-4", "a modern PDF/X", or nothing in particular | `--format x4` (the default) | No |
| "PDF/X-1a", "X-1a:2001", "flattened PDF", "no transparency" | `--format x1a` | Yes |
| "PDF/X-3", "X-3:2002" | `--format x3` | Yes |
| "TIFF", "CMYK images", "one file per page", a raster workflow | `--format tiff` | Yes |

If the printer accepts PDF/X-4, send PDF/X-4. Every other format is made from it and can only lose something on the way.

```sh
open-press poster.html poster.pdf --profile printer.icc --format x1a
open-press poster.html poster.tif --profile printer.icc --format tiff --dpi 600
```

## Ghostscript

Every format but `x4` is written by Ghostscript. It is a separate program with its own licence, the AGPL, and it is not part of this package. Install it with `brew install ghostscript` on macOS or `apt install ghostscript` on Debian and Ubuntu. Without it `x4` works as before, and the other formats stop with exit code 2 and a line that says the same thing. If your Ghostscript goes by another name, such as `gswin64c` on Windows, give that name in the environment variable `OPEN_PRESS_GS`.

Ghostscript 10.06 is the version the tool was tested with. Older versions may flatten differently, and some may fail: Ubuntu 24.04's own package, Ghostscript 10.02.1, stops `--format x1a` with a rangecheck error. [Docker](docker.md) builds 10.06.0 for that reason.

The tool makes the PDF/X-4 first, exactly as it always did, and then hands it to Ghostscript. The inks do not change on the way: a grey that was on the black plate alone is still there afterwards. Ghostscript writes its numbers with its own rounding, so an ink can move by up to a tenth of a percent, which no press has ever noticed. The trim box, the bleed box, the title and the output profile are put back by this tool afterwards, because Ghostscript drops the first two and has its own ideas about the rest.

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

- PDF 1.3, CMYK only, no transparency. Ghostscript (`pdfwrite`, `-dPDFX=1`) rewrites the PDF/X-4 and flattens it.
- The CMYK values go through unchanged, because the same profile is given to Ghostscript on both sides. A black that was on the black plate stays there. Values may move by up to a tenth of a percent through rounding.
- Images are kept lossless (Flate) and are not resampled.
- The tool then puts back what Ghostscript drops or changes: the trim and bleed boxes, the output intent with the profile, the title and dates, a trailer ID, and the Info keys `GTS_PDFXVersion` (`PDF/X-1:2001`) and `GTS_PDFXConformance` (`PDF/X-1a:2001`). There is no XMP packet, which the standard does not ask for.
- Links are removed from `x1a` and `x3`, because a link is a printable annotation in the trim area, and those standards refuse one there.

## PDF/X-3:2002 (`x3`)

The same file as `x1a` with a different label: `GTS_PDFXVersion` is `PDF/X-3:2002` and there is no conformance key. PDF/X-3 would permit colours tagged with their own ICC profiles, but everything this tool writes is already plain CMYK, so there is nothing to tag. Choose it when the printer's preflight profile says X-3.

## CMYK TIFF (`tiff`)

For raster workflows and printers who want pictures, not PDFs.

- One file per page. The output name ends in `.tif`, and the pages are written as `name-1.tif`, `name-2.tif` and so on, even for one page.
- Four inks, 8 bits each, LZW compressed, the output profile embedded. Drawn by Ghostscript's `tiff32nc` device at `--dpi` (300 by default).
- A TIFF is pixels by nature, text included, so choose the resolution with `--dpi`.
- The edges of letters are smoothed. The edges of shapes are not, because smoothing leaves a pale seam where two shapes meet, and a press prints that seam faithfully.
- The page is the whole page including bleed. A TIFF has no trim box, so tell the printer the trim size.
- Each page names this tool in its Software tag, next to Ghostscript. The pixels and the profile are as Ghostscript wrote them.

## Transparency, and what flattening costs

PDF 1.3 cannot carry transparency, so `x1a` and `x3` must flatten it. CSS makes transparency more often than people expect: an `opacity` below 1, an `rgba()` colour, a `box-shadow`, a `mix-blend-mode`. In the PDF these become opacity, blend modes, soft masks and transparency groups, and the report names them by those four kinds. The flattening is done by Ghostscript, which is not subtle about it.

Here is the limit, said plainly. **A page that uses transparency anywhere becomes one picture of itself.** Not the shadow alone, and not the corner with the veil: the whole page, text included, at 300 dots per inch unless `--dpi` says otherwise. The letters on that page are no longer letters. They are pixels with hard edges, they cannot be selected, and at 300 dots per inch small type looks as if it had been faxed. A page that uses no transparency is left as it was, with its text and its vectors. The decision is made page by page, and one drop shadow is enough to condemn a page.

So, in order of preference:

1. Send PDF/X-4 if the printer takes it. Nothing is flattened.
2. Keep transparency off the pages that carry small text. A solid tint does the work of an `opacity`, and a border the work of a shadow.
3. If a page must be flattened, raise `--dpi` to 600. The file grows and the letters recover most of their dignity.

`--check` says what happened, page by page:

```
Format: PDF/X-1a:2001, written by Ghostscript 10.06.0
Transparency: page 2 (opacity, transparency group)
Flattened to pixels at 300 dpi: page 2 (100% of the page)
Text turned to pixels: page 2
```

The example poster uses no transparency, so its PDF/X-1a keeps every letter. `npm run example:x1a` builds it, and ends with these lines:

```
Format: PDF/X-1a:2001, written by Ghostscript 10.06.0
Transparency: none
Flattened to pixels: none
```

`findTransparency(pdf)` gives the same list of pages from the library, before you choose; see [the library reference](library.md#findtransparency).

Text turned to pixels is a warning and not a failure. The exit code stays 0, and without `--check` one line on the error stream mentions it. RGB left in the file is still the only thing that makes `--check` exit with 1. If the PDF/X-4 had RGB left in it, Ghostscript converts that too for `x1a`, `x3` and `tiff`. It goes through the profile, without the rules for greys and blacks, and it may come out as a small image. The exit code is still 1, because the rules were not applied to it.

Transparency is looked for the way Ghostscript looks for it: in what a page's resources name, whether or not the page ends up painting with it. The share of the page is measured from the size of the image Ghostscript wrote. All of this was measured with Ghostscript 10.06.0. Another version may flatten differently, and the report describes what is in the file, not what was hoped for.

Which CSS produces which PDF construct is Chromium's decision and can change between versions. The report describes the file, not the stylesheet.

## What none of the formats are

A certificate. The files are PDF/X in structure, and the tests check the structure, but conformance is decided by the printer's preflight (Acrobat Preflight, callas pdfToolbox, PitStop and their peers). If a preflight complains, please open an issue with its report.
