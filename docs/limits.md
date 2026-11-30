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
- Only an `@page` rule without a selector sets the exact size. A page sized by `@page :first` or by a named page keeps Chromium's rounding, which is up to about 0.6 pt. A size written with `var()`, or with a relative unit such as `em`, inside `calc()` or not, is not read either, and keeps Chromium's rounding. A `calc()` of absolute units, such as `calc(148mm + 6mm)`, is read.
- When the page links a stylesheet that cannot be read a second time, such as one on a site that has gone away, or one that imports another, the page keeps Chromium's rounding as well, and `--bleed` is not added to a page that names no size.
- The resolution is measured for images drawn on the page and in forms, not for images in patterns, such as a tiled CSS background.
- A gradient inside a soft mask is converted to CMYK like any other, so its opacity follows the profile rather than the luminosity.
- Total ink is measured and reported, not limited.
- Windows is not proven. The tests run there as an experiment only.
- The PDF rewriting rests on pdf-lib, whose last release was in November 2021. See [the roadmap](roadmap.md#a-dependency-to-watch).
- The file is PDF/X-4, PDF/X-1a or PDF/X-3 in structure, but it is not a certificate. The printer's preflight has the last word.
