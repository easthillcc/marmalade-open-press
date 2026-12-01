# Colour

Marmalade Open Press, made by [Marmalade](https://marmalade.family).

How the tool chooses the inks for a colour, what the underlay does, and how to say exactly what a colour should print as. For the steps of the whole conversion, see [How it works](how-it-works.md).

## How a colour is chosen

Every vector colour goes through four rules, in this order. The first rule that applies wins.

1. **Colour table.** The colour is within 1.5 levels per channel of an entry's hex colour. The entry's inks are used exactly as written.
2. **White.** Pure white gets no ink at all, so the underlay never tints the paper.
3. **Grey.** Red, green and blue within 1.5 levels of each other. Any such grey gets the underlay, and a black that prints the same lightness as the grey.
4. **Profile.** Everything else goes through the ICC profile.

The black ramp works like this. A plain ICC conversion puts a grey on all four plates: through the stand-in profile, `#333333` comes out as about 16/4/20/88, four plates and four chances to misregister, for a colour that black could print alone. The tool instead measures what each of the 256 strengths of black (with the underlay under it) prints through the profile, as CIE L\*. A grey is then given the strength of black whose L\* matches the L\* of the grey. So a grey prints at the lightness it had, and it is made of black alone.

Images are not sorted by these rules. Every pixel of an image goes through the profile. A photograph has no greys in the useful sense: every near-neutral pixel sits next to one that is not, and forcing some of them to the black plate would make blotches. Text drawn as an image, a screenshot of a heading, say, is therefore four-colour. Draw text as text.

Shadows are a special case, and not an RGB one. Chromium draws a `box-shadow` or a `text-shadow` through a luminosity soft mask, which is a grey picture of how opaque the shadow is at each point. The colours in that picture are opacity, not ink, so they do not go through the profile. Each becomes the grey of the same luminosity, 0.3 R + 0.59 G + 0.11 B, which is how PDF reads an RGB colour in such a mask, and its images go the same way. The shadow is exactly as dark as it was, and nothing in it is left in RGB.

## Underlay

Nobody notices a hairline of bare paper until the printer shows it to them, and then everybody does.

Black text on a tinted page sits on a colour that is not black. If the tint is knocked out under the letters, a misregistered plate leaves a hairline of bare paper around each letter. Keeping a little cyan, magenta and yellow under the black hides that hairline.

```sh
open-press poster.html poster.pdf --profile printer.icc --underlay 3,2,2
```

The underlay goes under every grey and black. White never gets any, so the paper stays clean. A grey so light that the underlay alone is already as dark gets the underlay and no black: with `3,2,2`, `#f5f5f5` prints as 3/2/2/0. If your lightest greys must stay on the black plate alone, list them in a colour table. Values such as `3,2,2` or `8,0,2` are examples only. Ask your printer what they want. A black listed in a colour table gets none; see [The colour table](#the-colour-table).

## The colour table

A colour table lets you say exactly what a colour should print as. The table is yours to write. The package ships one preset, `classic`, to show the form.

A table is a JSON array. Each entry has a `name`, a `hex` colour and `cmyk` in percent:

```json
[
  { "name": "Text black", "hex": "#000000", "cmyk": [0, 0, 0, 100] }
]
```

The preset `classic` is this file, copied in full:

```json
[
  { "name": "Text black", "hex": "#000000", "cmyk": [0, 0, 0, 100] },
  { "name": "Paper white", "hex": "#FFFFFF", "cmyk": [0, 0, 0, 0] },
  { "name": "Rich black for large type", "hex": "#0A0A0A", "cmyk": [60, 40, 40, 100] },
  { "name": "Process cyan", "hex": "#00AEEF", "cmyk": [100, 0, 0, 0] }
]
```

Use it with `--colours classic`, or your own table with `--colours my-table.json`. From the library, `loadColourTable` reads either; see [the library reference](library.md#loadcolourtable).

A table entry wins over every other rule, and its inks are printed exactly as written. That has one consequence to know about. Black text listed in a table, as `#000000` is in `classic`, gets no underlay. If you want the underlay under your black text, leave `#000000` out of your table.

A colour matches an entry when each channel is within 1.5 levels of the entry's hex value, channel by channel. The table applies to text, shapes and the colour stops of gradients. It does not apply to the pixels inside images.
