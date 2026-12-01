# The library

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

The package has two layers, and each works alone. This page is the reference for both, and for the third step that writes the older formats.

- `render` takes an HTML file path, a URL or HTML markup, and returns an RGB PDF drawn by Chromium at the exact page size.
- `convert` takes any RGB PDF, from any source, and returns a CMYK PDF/X-4 and a report.
- `exportAs` takes the PDF/X-4 that `convert` returned and writes it as PDF/X-1a, PDF/X-3 or TIFF pages.

```js
import { render, convert, loadColourTable } from 'marmalade-open-press';

const rgb = await render('poster.html', { bleed: 3 });
const colours = await loadColourTable('classic');
const { pdf, report } = await convert(rgb, {
  profile: 'printer.icc',
  underlay: [3, 2, 2],
  colours,
  bleed: 3,
});
```

The package is ES modules, for Node 22 or later. TypeScript declarations ship with it, written from the JSDoc of the source when the package is published, so an editor knows every option below without anything to install.

## `render`

`render(input, options)` returns an RGB PDF as a `Uint8Array`. `input` is a file path, an `http(s)` or `file://` URL, or HTML markup (a string that starts with `<`). The page size comes from the page's `@page` rule, exactly. See [Page size and bleed](cli.md#page-size-and-bleed).

| Option | Type | Default |
|---|---|---|
| `bleed` | millimetres. Used only by a page that names no size, which is printed on A5 plus the bleed on every side, as `--bleed` does. A page that names its own size keeps it. | `0` |
| `timeout` | milliseconds to wait for the page to load. `0` means no limit. | `30000` |
| `waitUntil` | when the page counts as loaded: `'load'`, `'domcontentloaded'` or `'networkidle'`. | `'networkidle'`, so images and web fonts have arrived before the page is printed |
| `browser` | a Playwright `Browser` that you launched. See below. | `render` launches its own Chromium and closes it |
| `onMissing` | a function called with the address of each file the page asks for and does not get: an image, a stylesheet, a font or a script that is not there, or that its server refuses. Each address is told once. | nothing is told |

A page that asks for a file it does not get is printed all the same, with Chromium's broken-image mark or a fallback font in its place, and `render` does not fail. `onMissing` is the only sign of it; the command line turns it into the warning `missing-files`.

A page that does not finish loading within the timeout fails with the code `PAGE_TIMEOUT`. To fix it, raise `timeout`, or use `waitUntil: 'load'`, which does not wait for the network to go quiet. The error message does not say this, because the command line and the MCP tool have no such option.

### One Chromium for many PDFs

Starting a browser takes longer than drawing a page. To print many pages, launch one Chromium, give it to `render` each time, and close it yourself. `render` opens its own page in it and closes only that page, never the browser.

```js
import { chromium } from 'playwright';
import { render } from 'marmalade-open-press';

const browser = await chromium.launch();
try {
  for (const page of ['a.html', 'b.html', 'c.html']) {
    const rgb = await render(page, { browser });
    // convert it, and write it where it goes
  }
} finally {
  await browser.close();
}
```

Playwright is loaded only when `render` has to launch a browser. A program that gives its own `browser`, or that only calls `convert`, does not load it.

## `convert`

`convert(pdfBytes, options)` takes any RGB PDF and returns `{ pdf, report }`. All options are optional.

| Option | Type | Default |
|---|---|---|
| `profile` | the path of an ICC profile, or the profile's bytes (a `Uint8Array` or a `Buffer`) | the stand-in profile |
| `underlay` | `[c, m, y]` in percent | `[0, 0, 0]` |
| `colours` | array of colour table entries | none |
| `bleed` | millimetres; it sets the trim box, so pass the same value to `render` | `0` |

A profile given as bytes is kept in a temporary file only while the conversion runs, and the file is removed afterwards, also when the conversion fails. That suits a profile that lives in a database or comes from an upload:

```js
import { readFile } from 'node:fs/promises';
import { convert } from 'marmalade-open-press';

const profileBytes = await readFile('printer.icc'); // from wherever you keep it
const { pdf } = await convert(rgbPdf, { profile: profileBytes });
```

### Without the render layer

The colour step has a door of its own. It does not load the render layer, so it does not need Playwright, and it works on a PDF that something else drew:

```js
import { convert } from 'marmalade-open-press/convert';
```

It is the same `convert`, with the same options and the same report.

### The report of `convert`

| Field | Meaning |
|---|---|
| `profile` | The output profile's name. For the stand-in it is `Stand-in CMYK profile, not for press (Marmalade Open Press)`. |
| `standIn` | `true` when the stand-in profile was used. |
| `vectors` | Vector colours converted, by any rule. |
| `neutrals` | Of those, greys, black and white. |
| `tableHits` | Of those, colours taken from the colour table. |
| `images` | Images converted. |
| `maxInk` | The heaviest total ink met, in percent, across vectors and image pixels. |
| `left` | Items left as they were. Each has `what` and `rgb`, and `rgb` is `true` when the item still holds RGB. |
| `trim` | The finished size of the first page, `{ width, height }` in millimetres, from its trim box. |
| `bleed` | The bleed on every side, in millimetres. |
| `lowestPpi` | The image with the lowest resolution at its placed size, as `{ ppi, image, page }`, or `null` when no image is drawn. `image` is its object number. |
| `type3Fonts` | The names of the Type 3 fonts, which some printers refuse. |

## `loadColourTable`

`loadColourTable(nameOrPath)` returns a checked table from a preset name such as `classic`, or from a JSON file. Pass the result to `convert` as `colours`. The form of a table is in [Colour](colour.md#the-colour-table).

## `exportAs`

`exportAs(pdfX4, format, options)` takes the bytes that `convert` returned, a format from `FORMATS` (`'x4'`, `'x1a'`, `'x3'`, `'tiff'`) and two options. It returns `files` and a `report`. `files` holds one PDF, or one TIFF per page. With `'x4'` it gives the same bytes back.

| Option | Meaning |
|---|---|
| `dpi` | The resolution of TIFF pages and of flattened pages. `300` by default, from 72 to 2400. |
| `engine` | What makes the other formats: `'native'`, the default, which needs nothing else, or `'ghostscript'`, which needs Ghostscript on the machine. Without the option, the environment variable `OPEN_PRESS_ENGINE` is read, and then `'native'` is used. |

```js
import { exportAs, findTransparency, OpenPressError, ERROR_CODES } from 'marmalade-open-press';

const { files, report } = await exportAs(pdf, 'x1a', { dpi: 600 });
const pages = await findTransparency(pdf);
```

The native engine refuses a PDF that holds something it does not draw. `exportAs` then throws an `OpenPressError` with the code `RASTER_UNSUPPORTED`, whose message names the feature and the page, and returns nothing. It never falls back to Ghostscript by itself, because the two engines do not give the same pixels. To do so yourself:

```js
let result;
try {
  result = await exportAs(pdf, 'tiff');
} catch (error) {
  if (!(error instanceof OpenPressError) || error.code !== ERROR_CODES.RASTER_UNSUPPORTED) throw error;
  result = await exportAs(pdf, 'tiff', { engine: 'ghostscript' });
}
```

[Output formats](output-formats.md#the-two-engines) says what differs between the two, and [Limits](limits.md#the-native-engine) what the native engine refuses.

The `report` of `exportAs` has these fields:

| Field | Meaning |
|---|---|
| `format` | The format written. |
| `pages` | The number of pages. |
| `dpi` | The resolution used, or `null` for `x4`. |
| `engine` | What made the files: `'native'` or `'ghostscript'`. `null` for `x4`. |
| `ghostscript` | The version of Ghostscript, when Ghostscript did the work. Otherwise `null`. |
| `transparency` | One entry per page, with `page` and `kinds`. The kinds are `opacity`, `blend mode`, `soft mask` and `transparency group`. An empty list means the page has none. |
| `pixels` | For `x1a` and `x3`, one entry per page: `flattened`, `share` (the part of the page the image covers, from 0 to 1), `textLost` and `imagesAdded`. Empty for the other formats. |

## `findTransparency`

`findTransparency(pdfBytes)` returns the same `transparency` list for any PDF, with no engine at work. It is the question to ask before choosing a format. A transparency group that changes nothing is left out: one with no colour space of its own, not a knockout group, on a page with no opacity, blend mode or soft mask. Chromium writes such groups on pages that paint with no transparency at all.

## Errors

Every failure the tool explains is an `OpenPressError`. Its `message` is one plain sentence for a person. Its `code` is for a program, and is one of the values of `ERROR_CODES`. Both are exported. Read the code, not the words of the message, which may be reworded. Codes are not renamed or removed in a minor release.

```js
import { render, OpenPressError, ERROR_CODES } from 'marmalade-open-press';

try {
  await render('page.html', { timeout: 5000 });
} catch (error) {
  if (error instanceof OpenPressError && error.code === ERROR_CODES.PAGE_TIMEOUT) {
    // try again with a longer timeout
  } else {
    throw error;
  }
}
```

| Code | When |
|---|---|
| `INVALID_OPTION` | An option or an argument is not valid: a bleed, an underlay, a timeout, a resolution, a format, the usage of the command line. |
| `INPUT_NOT_FOUND` | The page file to print cannot be read. |
| `PAGE_TIMEOUT` | The page did not finish loading within the timeout. |
| `PLAYWRIGHT_MISSING` | The `playwright` package is not installed. |
| `CHROMIUM_MISSING` | Playwright is there, but its Chromium browser is not installed. |
| `GHOSTSCRIPT_MISSING` | The engine `ghostscript` was asked for, and Ghostscript is not installed. |
| `GHOSTSCRIPT_FAILED` | Ghostscript is there but did not do its work: a broken install, or a run that failed. |
| `INVALID_PROFILE` | The ICC profile cannot be read, is not a CMYK profile, or is not given as a path or as bytes. |
| `INVALID_COLOUR_TABLE` | The colour table is missing, is not valid JSON, or has an entry that is not valid. |
| `INVALID_PDF` | The PDF given to `exportAs` is not one that `convert` wrote, or the PDF given to `convert` already names a PDF/X output profile: it is converted already. |
| `OUTSIDE_ROOT` | A path asked for by the MCP server is outside the folder it is confined to (`OPEN_PRESS_ROOT`). See [AI assistants](assistants.md#confine-the-server-to-a-folder). |
| `RASTER_UNSUPPORTED` | The native engine does not draw something in the PDF. The message names it and its page. Nothing is written; the engine `ghostscript` is the way out. |
| `OUTPUT_NOT_WRITTEN` | The command line cannot write the output, because its folder does not exist. |

A failure the tool has no code for, such as an unreadable PDF handed to `convert`, is an ordinary `Error`. The command line puts the code in its `--json` failure, and the MCP server in its result; both give `null` when there is none. See [The report as JSON](cli.md#the-report-as-json).
