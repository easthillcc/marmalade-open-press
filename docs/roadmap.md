# Roadmap

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

What is proven, what is not, and what may come. There are no dates here and no promises.

## Where the project stands

The project is new: it was first released in November 2026. It has one maintainer. Its maker uses it in production for its own printing, and it has few outside users yet. Issues are read. A security report gets an answer within a week, as [SECURITY.md](../SECURITY.md) says, and nothing more is promised here.

## Not proven yet

- **Windows.** The tests run on Linux and macOS. On Windows they run as an experiment that cannot fail the build, and nobody has yet used the tool there.
- **A commercial preflight.** No result from a commercial preflight tool is published. The files are PDF/X in structure, and the tests check the structure, but a printer's preflight has the last word.
- **The native engine on a press.** The engine that makes PDF/X-1a, PDF/X-3 and TIFF by default is new. Its files are checked by the tests, pixel by pixel on pages made for them, and not yet by a press proof or a commercial preflight. It draws what Chromium prints and refuses the rest: [Limits](limits.md#the-native-engine) has the list.
- **Other Ghostscript versions.** Ghostscript 10.06 is the version the Ghostscript engine was tested with. Older ones may flatten differently or fail: Ubuntu 24.04's Ghostscript 10.02.1 stops `--format x1a --engine ghostscript` with a rangecheck error. See [Output formats](output-formats.md#ghostscript).

## What may come

Candidates, in no order. None of them is started.

- Text in fonts without instructions fitted to the grid as Ghostscript fits it, and less memory for the native engine, which today needs up to twice as much as Ghostscript at 600 dpi.
- A cap on total ink. Today it is measured and reported, not limited.
- Compressed CMYK images. Today they are lossless, so files are large.
- Spot colours and overprint.
- A published container image. Today [Docker](docker.md) means building it yourself.
- Type-checking the source in CI.

## What is not planned

- A typesetting engine, or CSS Paged Media features beyond what Chromium prints. For footnotes and running heads, lay the page out with an engine made for it and give its PDF to `convert`. See [the comparison](comparison.md).
- A hosted service.

## A dependency to watch

The PDF rewriting rests on pdf-lib. Its latest release on npm is 1.17.1, published on 6 November 2021. The tool pins that version.
