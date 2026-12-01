# Limits

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

Every tool has a list of things it will not do. This is ours, and it is shorter than most. What may change is on the [roadmap](roadmap.md).

- Flate images and vector colours are read as sRGB, whatever ICC profile their colour space names. A JPEG with its own embedded profile is converted using that profile. Flat graphics inside an image are not matched against the colour table.
- A form or pattern with no `/Resources` of its own, which borrows the page's, is not followed for named colour spaces.
- Converted images are stored as lossless raw CMYK. The files are larger than the JPEGs they came from.
- Gradients are converted at their colour stops, and the ink between two stops is interpolated.
- Linear, radial, repeating and conic gradients are all converted. Chromium writes the repeating and conic ones as small PostScript programs, and only the programs it writes are read. Any other function, a mesh shading and a shading with a background are left in RGB, and the report names the shading type and the function type. Inline images are left and reported too.
- Colour space state is tracked within one content stream, not across the several streams a page may have.
- For PDF/X-1a and PDF/X-3, a page that uses transparency becomes one image, text included. See [Output formats](output-formats.md#transparency-and-what-flattening-costs).
- The native engine, which makes PDF/X-1a, PDF/X-3 and TIFF by default, does not draw everything a PDF can hold. See [The native engine](#the-native-engine) below.
- Only an `@page` rule without a selector sets the exact size. A page sized by `@page :first` or by a named page keeps Chromium's rounding, which is up to about 0.6 pt. A size written with `var()`, or with a relative unit such as `em`, inside `calc()` or not, is not read either, and keeps Chromium's rounding. A `calc()` of absolute units, such as `calc(148mm + 6mm)`, is read.
- When the page links a stylesheet that cannot be read a second time, such as one on a site that has gone away, or one that imports another, the page keeps Chromium's rounding as well, and `--bleed` is not added to a page that names no size.
- The resolution is measured for images drawn on the page and in forms, not for images in patterns, such as a tiled CSS background.
- A gradient inside a soft mask is converted to CMYK like any other, so its opacity follows the profile rather than the luminosity.
- Total ink is measured and reported, not limited.
- Windows is not proven. The tests run there as an experiment only.
- The PDF rewriting rests on pdf-lib, whose last release was in November 2021. See [the roadmap](roadmap.md#a-dependency-to-watch).
- The file is PDF/X-4, PDF/X-1a or PDF/X-3 in structure, but it is not a certificate. The printer's preflight has the last word.

## The native engine

The native engine makes `x1a`, `x3` and `tiff` with no other program. It was written for the PDFs this tool writes. What it does not draw it refuses, with the feature and the page in the message and the code `RASTER_UNSUPPORTED`, and nothing is written. `--engine ghostscript` is the way out; see [Output formats](output-formats.md#the-two-engines).

A PDF/X-1a or PDF/X-3 is refused only when a page that has to become an image holds one of these. A page without transparency is not drawn, so most of the list does not touch it. A TIFF draws every page.

It refuses:

- Colour that is still RGB, and Lab colour. The engine converts no colour: if `--check` says RGB is left, these formats fail.
- A font that is not a TrueType font written with two-byte glyph codes (Type 0, `Identity-H`, CIDFontType2 with its font file embedded) or a Type 3 font. Chromium writes these two. Type 1 fonts and fonts with CFF outlines are refused when the page has to be drawn; on a page of PDF/X-1a or PDF/X-3 that keeps its text they stay as they are. A Type 3 font is drawn filled, and its glyphs that give no colour of their own are drawn in cells as Ghostscript does (see below); a TrueType glyph placed by matching points is refused.
- Overprint, a transfer function, and "alpha is shape".
- A transparency group that is not isolated and has to mix with what is under it while it is drawn, and a knockout group.
- Mesh shadings (types 4 to 7), a shading with a bounding box, a shading pattern with a background or its own graphics state, and a sampled function with more than one input.
- An uncoloured tiling pattern, a stencil mask painted with a pattern, and a tiling pattern of more than 200 000 tiles.
- Images packed with JPEG 2000, JBIG2 or CCITT, a progressive JPEG, an image with its mask inside its own data, and a soft mask with a matte colour and another size than its image.
- Optional content (layers), a `DefaultGray`, `DefaultRGB` or `DefaultCMYK` colour space, a `CropBox` that differs from the `MediaBox`, and a page turned by an angle that is not a quarter turn.
- A blend mode, a graphics state key or an operator it does not know.

A failure the engine did not foresee is reported the same way, with the words `could not draw this page`, and the same way out.

What it draws differently from Ghostscript:

- Text in a TrueType font is fitted to the pixel grid, as Ghostscript does it: the engine runs the font's own instructions (`fpgm`, `prep`, `cvt ` and the program of each glyph) at the size of the text, so that stems and heights fall on whole pixels, and puts each glyph on a whole pixel. A font whose header asks for whole pixels per em is fitted at the size rounded to a whole number; the others at the exact size. Text that is turned, mirrored or sheared (a synthetic italic) is fitted too, at the size across; text that is stretched, a font without instructions, and a font whose instructions the engine cannot run are drawn from the exact outline. A font that falls back as a whole is listed, with the reason, in `hintingFallbacks` of the renderer that drew the page. The outline is then filled with the share of each pixel it covers, where Ghostscript smooths on a grid of 4 by 4 points, so the edges of letters can still differ by a level or two. Text drawn as a stroke or as a clip is not fitted.

  What still differs from Ghostscript, measured on pages the first pass was not tuned on: a font with no instructions at all (many system fonts, and most Asian ones) is drawn from the exact outline, where Ghostscript still fits its stems and heights to the grid in a way this engine does not reproduce, so such text is a little taller or thinner and its edges are soft where Ghostscript's are sharp; in a font with instructions, one letter in six or seven has an edge one pixel from Ghostscript's at some sizes; a size that falls exactly on half a pixel per em (9 pt at 300 dpi is 37.5) is rounded up here, and Ghostscript rounds it either way, depending on the page's numbers.
- The glyphs of a Type 3 font (the outline of stroked text, some bold and system fonts) are drawn as Ghostscript draws them, on a grid of 4 by 4, 2 by 2 or 1 cells per pixel that depends on the size of the font's box on the page, with the origin moved to a quarter, a half or a whole pixel across and a whole pixel down. On a measured set of 240 bars and rectangles the pixels match exactly. The sizes at which the grid changes (60 and 200 pixels, and about 38000 square pixels) were measured on a few hundred glyphs and are approximate near those limits; curved outlines differ by a cell here and there.
- A photograph drawn at another size than its own is filtered: the mean of the pixels under each dot when it is drawn smaller, a soft step between pixels when it is drawn larger. Ghostscript mostly takes the nearest pixel. Photographs do not match pixel for pixel.
- The TIFF is compressed with Deflate, not LZW, and its Software tag names this tool alone.
- A spot colour (Separation or DeviceN) is drawn in the inks of its alternate space. No spot plate is written.
- The profile is embedded, not applied, as with Ghostscript.

Other limits of the engine:

- Shapes are not smoothed, as with Ghostscript: a rounded corner or the edge of a turned photograph shows steps at the resolution of the page. A fill, a clip and a stroke paint every pixel the shape touches, with its edges taken to 1/256 of a pixel. A line with stroke adjustment is the width rounded plus one pixel thick, and a line thinner than a pixel is one pixel (a slanted one is one pixel for each step along its longer side, and its two ends are painted as Ghostscript paints them, to within a pixel); a page that does not set stroke adjustment has it on, as in Ghostscript. Curves in fills, clips and strokes are cut into 2^k equal steps by a flatness of one pixel, with the first and last piece turning along the end legs, and a wide stroke gets more steps; this was read from Ghostscript's pixels and matches it to a few pixels per shape, not exactly (circles of 12 to 15 pixels radius get 8 steps in Ghostscript and 4 here; pieces inside a stroked curve are joined with a bevel, which is close but not always identical). Gradients have the 256 levels of 8 bits and are not dithered.
- Along a curve, a pixel here and there still differs from Ghostscript's: a filled circle of 150 pixels across by about two pixels, a wide line on a tight curve by more.
- An edge that lies exactly on a pixel line can differ by one pixel from Ghostscript, which there depends on rounding inside it.
- An image that is not turned, or is turned by a quarter turn, is painted where Ghostscript paints it, also when an edge falls exactly on the centre of a pixel: edges cut down to 1/256 of a pixel, and a centre on the right edge is in, on the left edge out, on the top edge in, on the bottom edge out (a quarter turn swaps both). Which side of a half pixel an edge falls on depends on the 32-bit arithmetic of the matrices, so the engine keeps the matrices of `cm` as 32-bit numbers as Ghostscript does. An image turned by another angle keeps the plain rule: a centre inside the unit square.
- Text that runs past the edge of a clip is cut at the clip, as the PDF says. This is what a page with `overflow: hidden` asks for: Chromium writes the box as a rectangle clip, and a line too long for it loses the end of its last letter. Ghostscript cuts every other shape there but draws whole a letter that crosses the edge, so with `--engine ghostscript` that letter is complete. The engine follows the PDF.
- Ghostscript draws some repeating gradients with stripes missing or of uneven width (a `repeating-linear-gradient` with hard stops, which Chromium writes as a function-based shading or as a tiling pattern). The engine draws every stripe.
- Ghostscript draws an image in a tiling pattern one pixel larger, up and to the left, than the same image drawn directly. That is a fault, and the engine does not copy it.
- A line thinner than a sixteenth of a pixel may be drawn one pixel wide or not at all.
- A page is drawn in memory. Up to 40 million pixels it is held whole, at four bytes a pixel, next to its images, which are decoded whole. A larger page is drawn in bands of about 8 million pixels; a transparency group or a soft mask is then as large as a band.
- A TIFF larger than 4 GB cannot be written.
- It has not been checked against a press proof, nor by a commercial preflight.
