// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// What the native engine draws, read back from the pixels: pages made by hand, drawn at 72 dpi so that one point
// is one pixel. The pixel x, y is the point x, 72 - y of a page 144 by 72: PDF counts upwards, rows count downwards.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { PDFName } from 'pdf-lib';
import { exportAs } from '../src/export.js';
import { cmykPixels, x4Of } from './helpers/native.js';

const n = (text) => PDFName.of(text);

/** Draws pages at 72 dpi and gives their pixels. */
async function draw(pages) {
  const { files } = await exportAs(await x4Of(pages), 'tiff', { dpi: 72 });
  return Promise.all(files.map(cmykPixels));
}

/** Draws one page from its content and resources. */
const drawOne = async (content, resources = {}, more = {}) => (await draw([{ content, resources, ...more }]))[0];

const closeTo = (actual, expected, tolerance, what = '') => assert.ok(actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance), `${what} ${actual} is not ${expected}`);

/** A form XObject with the content given, the size of the page. */
const form = (doc, content, entries = {}) => doc.context.register(doc.context.flateStream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 144, 72], ...entries }));

/** An image XObject of 8 bits per component. */
const image = (doc, width, height, space, samples, entries = {}) => doc.context.register(doc.context.stream(deflateSync(Uint8Array.from(samples)), {
  Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: space, BitsPerComponent: 8, Filter: 'FlateDecode', ...entries,
}));

test('a page starts as bare paper, and y counts upwards', async () => {
  const page = await drawOne('0 0 0 1 k 0 0 10 5 re f');
  assert.deepEqual([page.width, page.height], [144, 72]);
  // The rectangle at the bottom left of the page is in the last five rows.
  assert.deepEqual(page.inksAt(0, 71), [0, 0, 0, 255]);
  assert.deepEqual(page.inksAt(9, 67), [0, 0, 0, 255]);
  assert.deepEqual(page.inksAt(10, 71), [0, 0, 0, 0]);
  assert.deepEqual(page.inksAt(0, 66), [0, 0, 0, 0]);
  assert.deepEqual(page.inksAt(0, 0), [0, 0, 0, 0]);
});

test('grey goes to the black plate alone, and a tint to the inks of its alternate space', async () => {
  const tint = { ColorSpace: { CS0: [n('Separation'), n('Spot'), n('DeviceCMYK'), { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 1, 0.5, 0], N: 1 }] } };
  const page = await drawOne('0.2 g 0 0 72 72 re f /CS0 cs 0.5 scn 72 0 72 72 re f', tint);
  assert.deepEqual(page.inksAt(10, 10), [0, 0, 0, 204]);
  assert.deepEqual(page.inksAt(100, 10), [0, 128, 64, 0]);
});

test('the clip keeps paint inside its path, Q gives the old clip back, and the even-odd rule leaves a hole', async () => {
  const page = await drawOne('q 10 10 20 20 re W n 0 0 0 1 k 0 0 144 72 re f Q 0 1 0 0 k 100 0 44 72 re f 1 0 0 0 k 50 20 30 30 re 60 30 10 10 re f*');
  assert.deepEqual(page.inksAt(15, 50), [0, 0, 0, 255]);
  assert.deepEqual(page.inksAt(5, 50), [0, 0, 0, 0]);
  assert.deepEqual(page.inksAt(15, 30), [0, 0, 0, 0]);
  assert.deepEqual(page.inksAt(120, 5), [0, 255, 0, 0]);
  assert.deepEqual(page.inksAt(55, 45), [255, 0, 0, 0]);
  assert.deepEqual(page.inksAt(65, 37), [0, 0, 0, 0]);
});

test('a stroke is painted with the alpha of strokes and a fill with the alpha of fills', async () => {
  const page = await drawOne('/G0 gs 0 0 0 1 K 0 0 0 1 k 10 w 0 36 m 144 36 l S 0 0 20 20 re f', { ExtGState: { G0: { CA: 0.5, ca: 1 } } });
  assert.deepEqual(page.inksAt(72, 36), [0, 0, 0, 128]);
  assert.deepEqual(page.inksAt(10, 62), [0, 0, 0, 255]);
  const other = await drawOne('/G0 gs 0 0 0 1 K 0 0 0 1 k 10 w 0 36 m 144 36 l S 0 0 20 20 re f', { ExtGState: { G0: { CA: 1, ca: 0.25 } } });
  assert.deepEqual(other.inksAt(72, 36), [0, 0, 0, 255]);
  assert.deepEqual(other.inksAt(10, 62), [0, 0, 0, 64]);
});

test('a dashed line from the content stream, and a line width and a cap from a graphics state', async () => {
  // Stroke adjustment is off, so that the lines have the widths they are given (Ghostscript has it on unless a page turns it off).
  const page = await drawOne('/G1 gs 0 0 0 1 K 4 w [8 8] 0 d 0 36 m 144 36 l S /G0 gs 20 10 m 40 10 l S', { ExtGState: { G1: { SA: false }, G0: { LW: 6, LC: 2, D: [[], 0] } } });
  assert.deepEqual([page.inksAt(4, 36), page.inksAt(12, 36), page.inksAt(20, 36)].map((inks) => inks[3]), [255, 0, 255]);
  assert.deepEqual([page.inksAt(4, 33)[3], page.inksAt(4, 34)[3], page.inksAt(4, 37)[3], page.inksAt(4, 38)[3]], [0, 255, 255, 0]);
  // The second line is solid, 6 wide, and its square caps reach 3 points past each end.
  assert.deepEqual([16, 17, 30, 42, 43].map((x) => page.inksAt(x, 61)[3]), [0, 255, 255, 255, 0]);
  assert.deepEqual([58, 59, 64, 65].map((y) => page.inksAt(30, y)[3]), [0, 255, 255, 0]);
});

test('a page that does not say otherwise has stroke adjustment on, as in Ghostscript: a straight line is its width rounded plus one pixel', async () => {
  const columns = (page) => [...Array(60).keys()].filter((x) => page.inksAt(x, 30)[3] === 255);
  const on = await drawOne('0 0 0 1 K 12 w 20 5 m 20 50 l S');
  const off = await drawOne('/G0 gs 0 0 0 1 K 12 w 20 5 m 20 50 l S', { ExtGState: { G0: { SA: false } } });
  assert.deepEqual([columns(on)[0], columns(on).at(-1)], [14, 26]);
  assert.deepEqual([columns(off)[0], columns(off).at(-1)], [14, 25]);
});

test('a slanted line thinner than a pixel is one pixel a row, as in Ghostscript, and a wider line is not', async () => {
  // At 72 dpi a point is a pixel. This line climbs 40 rows while it moves 30 across.
  const inkedPerRow = (page, row) => [...Array(60).keys()].filter((x) => page.inksAt(x, row)[3] > 0).length;
  const thin = await drawOne('0 0 0 1 K 0.4 w 10 10 m 40 50 l S');
  for (let y = 28; y <= 58; y += 5) assert.equal(inkedPerRow(thin, y), 1, `row ${y}`);
  // The pixel of a row is the one that holds the line at the middle of the row: the row from 39 to 40 up has its middle at 39.5, where x = 10 + 30 * 29.5 / 40 = 32.1.
  assert.equal(thin.inksAt(32, 72 - 40)[3], 255);
  const wide = await drawOne('0 0 0 1 K 3 w 10 10 m 40 50 l S');
  assert.ok(inkedPerRow(wide, 38) >= 3, 'a line of three pixels is not thinned');
});

test('a line adjusted to the grid is centred on the pixel edge it is a hair short of, as Ghostscript holds it to 1/256 of a pixel', async () => {
  // The line at x = 500 is at 49.99997 on the device: that is 50 at 1/256, and the line of seven pixels is from 47 to 53.
  const page = await drawOne('0.09999994 0 0 1 0 0 cm 0 0 0 1 K 62.5 w 500 5 m 500 50 l S');
  const columns = [...Array(100).keys()].filter((x) => page.inksAt(x, 30)[3] === 255);
  assert.deepEqual([columns[0], columns.at(-1)], [47, 53]);
});

test('a line that leans by less than 1/256 of a pixel is straight, and is adjusted to the grid', async () => {
  const page = await drawOne('0 0 0 1 K 6.25 w 20 5 m 20.001 50 l S');
  const columns = [...Array(60).keys()].filter((x) => page.inksAt(x, 30)[3] === 255);
  assert.deepEqual([columns[0], columns.at(-1)], [17, 23]);
});

test('an axial gradient goes from its first colour to its last along its axis, and paints past its ends only when extended', async () => {
  const shading = (extend) => ({ Shading: { Sh0: { ShadingType: 2, ColorSpace: 'DeviceCMYK', Coords: [36, 0, 108, 0], Function: { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0, 0, 1], N: 1 }, Extend: extend } } });
  const page = await drawOne('/Sh0 sh', shading([false, true]));
  for (const x of [36, 54, 72, 90, 107]) closeTo(page.inksAt(x, 30), [0, 0, 0, (255 * (x + 0.5 - 36)) / 72], 1, `x ${x}`);
  // Before the start nothing is painted; past the end the last colour goes on.
  assert.deepEqual(page.inksAt(20, 30), [0, 0, 0, 0]);
  assert.deepEqual(page.inksAt(130, 30), [0, 0, 0, 255]);
  // The same gradient as a pattern fills only the shape.
  const pattern = { Pattern: { P0: { PatternType: 2, Shading: shading([true, true]).Shading.Sh0 } } };
  const filled = await drawOne('/Pattern cs /P0 scn 0 0 144 36 re f', pattern);
  closeTo(filled.inksAt(72, 50), [0, 0, 0, 128], 2);
  assert.deepEqual(filled.inksAt(72, 20), [0, 0, 0, 0]);
  assert.deepEqual(filled.inksAt(10, 50), [0, 0, 0, 0]);
});

test('a gradient that is not extended, and a function-based shading, paint every pixel their ends or their domain touch', async () => {
  const black = { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 1], C1: [0, 0, 0, 1], N: 1 };
  // Ends at 20.2 and 40.2: pixels 20 to 40, the first and the last touched by only a part.
  const axial = await drawOne('/Sh0 sh', { Shading: { Sh0: { ShadingType: 2, ColorSpace: 'DeviceCMYK', Coords: [20.2, 0, 40.2, 0], Extend: [false, false], Function: black } } });
  const inked = (page, x, y) => page.inksAt(x, y)[3] === 255;
  assert.deepEqual([19, 20, 40, 41].map((x) => inked(axial, x, 30)), [false, true, true, false]);
  // A function-based shading over x 50.7 to 70.3 and y 10.2 to 30.4 of the page: columns 50 to 70, rows 42 to 61.
  const fn = (doc) => doc.context.register(doc.context.flateStream('{ pop pop 0 0 0 1 }', { FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] }));
  const [based] = await draw((doc) => [{ content: '/P0 scn 0 0 144 72 re f'.replace('/P0 scn', '/Pattern cs /P0 scn'), resources: { Pattern: { P0: doc.context.register(doc.context.obj({ PatternType: 2, Shading: { ShadingType: 1, ColorSpace: 'DeviceCMYK', Domain: [0, 1, 0, 1], Matrix: [19.6, 0, 0, 20.2, 50.7, 10.2], Function: fn(doc) } })) } } }]);
  const box = (page) => {
    const xs = [];
    const ys = [];
    for (let y = 0; y < page.height; y += 1) for (let x = 0; x < page.width; x += 1) if (inked(page, x, y)) { xs.push(x); ys.push(y); }
    return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  };
  assert.deepEqual(box(based), [50, 70, 41, 61]);
});

test('a radial gradient is its first colour at the centre and its last at the rim', async () => {
  const page = await drawOne('/Sh0 sh', { Shading: { Sh0: { ShadingType: 3, ColorSpace: 'DeviceCMYK', Coords: [72, 36, 0, 72, 36, 30], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0, 0], C1: [0, 0, 1, 0], N: 1 } } } });
  closeTo(page.inksAt(72, 36), [255, 0, 0, 0], 8);
  closeTo(page.inksAt(72 + 15, 36), [128, 0, 128, 0], 8);
  closeTo(page.inksAt(72 + 29, 36), [0, 0, 255, 0], 8);
  assert.deepEqual(page.inksAt(72 + 40, 36), [0, 0, 0, 0]);
});

test('a blend mode mixes with what is under it: multiply darkens, screen over black lightens', async () => {
  const page = await drawOne('0 0 0 0.5 k 0 0 144 72 re f /G0 gs 0 0 72 72 re f /G1 gs 72 0 72 72 re f', { ExtGState: { G0: { BM: 'Multiply' }, G1: { BM: 'Screen' } } });
  closeTo(page.inksAt(30, 30), [0, 0, 0, 191.5], 1);
  closeTo(page.inksAt(100, 30), [0, 0, 0, 64], 1);
});

test('an isolated group with an alpha is painted as one thing: where its shapes overlap it is no darker', async () => {
  const pages = (doc) => [{
    content: '/G0 gs /Fm0 Do',
    resources: {
      ExtGState: { G0: { ca: 0.5 } },
      XObject: { Fm0: form(doc, '0 0 0 1 k 0 0 60 72 re f 40 0 60 72 re f', { Group: { S: 'Transparency', I: true, CS: 'DeviceCMYK' } }) },
    },
  }];
  const [page] = await draw(pages);
  assert.deepEqual([page.inksAt(20, 30), page.inksAt(50, 30), page.inksAt(80, 30), page.inksAt(120, 30)], [[0, 0, 0, 128], [0, 0, 0, 128], [0, 0, 0, 128], [0, 0, 0, 0]]);
});

test('a group that would have to mix with what is under it while it is drawn, or knock out, is refused', async () => {
  const withGroup = (group) => (doc) => [{ content: '/G0 gs /Fm0 Do', resources: { ExtGState: { G0: { ca: 0.5 } }, XObject: { Fm0: form(doc, '0 0 0 1 k 0 0 60 72 re f', { Group: group }) } } }];
  await assert.rejects(draw(withGroup({ S: 'Transparency' })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: non-isolated group that needs compositing is not supported/ });
  await assert.rejects(draw(withGroup({ S: 'Transparency', I: true, K: true })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: knockout group is not supported/ });
});

test('a form is drawn through its matrix and clipped to its box', async () => {
  const pages = (doc) => [{
    content: '/Fm0 Do',
    resources: { XObject: { Fm0: form(doc, '0 1 0 0 k 0 0 144 72 re f', { BBox: [0, 0, 10, 10], Matrix: [2, 0, 0, 2, 30, 20] }) } },
  }];
  const [page] = await draw(pages);
  // The box 10 by 10 becomes 20 by 20 at 30, 20: rows 32 to 51.
  assert.deepEqual([page.inksAt(30, 51), page.inksAt(49, 32), page.inksAt(29, 40), page.inksAt(50, 40), page.inksAt(40, 31), page.inksAt(40, 52)], [[0, 255, 0, 0], [0, 255, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]);
});

test('a soft mask lets through as much paint as its group is light', async () => {
  const pages = (doc) => {
    const group = form(doc, '0.5 g 0 0 72 72 re f 1 g 72 0 36 72 re f', { Group: { S: 'Transparency', I: true, CS: 'DeviceGray' } });
    return [{ content: '/G0 gs 0 0 0 1 k 0 0 144 72 re f', resources: { ExtGState: { G0: { SMask: { Type: 'Mask', S: 'Luminosity', G: group } } } } }];
  };
  const [page] = await draw(pages);
  closeTo(page.inksAt(30, 30), [0, 0, 0, 127.5], 1);
  assert.deepEqual(page.inksAt(90, 30), [0, 0, 0, 255]);
  // Where the group painted nothing the mask is black: nothing shows.
  assert.deepEqual(page.inksAt(130, 30), [0, 0, 0, 0]);
});

test('an image keeps its inks and its top row at the top, and a soft mask on it makes it part transparent', async () => {
  // Four pixels: cyan and magenta above yellow and black.
  const quarters = [255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255];
  const pages = (doc) => {
    const mask = image(doc, 1, 1, 'DeviceGray', [128]);
    return [
      { content: 'q 144 0 0 72 0 0 cm /Im0 Do Q', resources: { XObject: { Im0: image(doc, 2, 2, 'DeviceCMYK', quarters) } } },
      { content: 'q 144 0 0 72 0 0 cm /Im0 Do Q', resources: { XObject: { Im0: image(doc, 2, 2, 'DeviceCMYK', quarters, { SMask: mask }) } } },
      { content: 'q 144 0 0 72 0 0 cm /Im0 Do Q', resources: { XObject: { Im0: image(doc, 2, 1, 'DeviceGray', [0, 255]) } } },
    ];
  };
  const [plain, masked, grey] = await draw(pages);
  // The middle of each quarter of the page is the middle of one pixel of the image.
  // A dot is read at its own middle, half a point off, so a little of the neighbours comes in.
  closeTo(plain.inksAt(36, 18), [255, 0, 0, 0], 8);
  closeTo(plain.inksAt(108, 18), [0, 255, 0, 0], 8);
  closeTo(plain.inksAt(36, 54), [0, 0, 255, 0], 8);
  closeTo(plain.inksAt(108, 54), [0, 0, 0, 255], 8);
  // Drawn larger than it is, the image goes softly from one pixel to the next: halfway, half of each.
  closeTo(plain.inksAt(72, 18), [128, 128, 0, 0], 8);
  closeTo(plain.inksAt(36, 36), [128, 0, 128, 0], 8);
  // At the edge of the page the image is its own edge pixel, not a mix with the paper.
  closeTo(plain.inksAt(0, 0), [255, 0, 0, 0], 0);
  closeTo(masked.inksAt(36, 18), [128, 0, 0, 0], 4);
  // A grey image is black ink only.
  closeTo(grey.inksAt(36, 36), [0, 0, 0, 255], 4);
  closeTo(grey.inksAt(108, 36), [0, 0, 0, 0], 4);
});

test('an image drawn smaller than it is takes the mean of the pixels under each dot', async () => {
  // A chessboard of 16 by 16 black and white pixels on a square of 4 points: each dot covers 16 of them, half black.
  const board = [];
  for (let y = 0; y < 16; y += 1) for (let x = 0; x < 16; x += 1) board.push((x + y) % 2 ? 255 : 0);
  const pages = (doc) => [{ content: 'q 4 0 0 4 10 10 cm /Im0 Do Q', resources: { XObject: { Im0: image(doc, 16, 16, 'DeviceGray', board) } } }];
  const [page] = await draw(pages);
  for (const [x, y] of [[10, 58], [13, 61], [11, 60]]) closeTo(page.inksAt(x, y), [0, 0, 0, 127.5], 3, `${x},${y}`);
  assert.deepEqual(page.inksAt(14, 60), [0, 0, 0, 0]);
});

test('a stencil mask is painted with the fill colour where its bits say, and an inline image is read from the content', async () => {
  const pages = (doc) => [{
    content: [
      '0 1 0 0 k q 40 0 0 20 0 0 cm /Im0 Do Q',
      // An inline image of two grey pixels, as hexadecimal text: black, then white.
      'q 40 0 0 20 100 0 cm BI /W 2 /H 1 /BPC 8 /CS /G /F /AHx ID 00FF> EI Q',
    ].join('\n'),
    resources: { XObject: { Im0: doc.context.register(doc.context.flateStream(Uint8Array.from([0b01000000]), { Type: 'XObject', Subtype: 'Image', Width: 2, Height: 1, ImageMask: true, BitsPerComponent: 1 })) } },
  }];
  const [page] = await draw(pages);
  // A 0 bit paints: the left half is magenta, the right half is left as it was.
  closeTo(page.inksAt(10, 60), [0, 255, 0, 0], 8);
  closeTo(page.inksAt(30, 60), [0, 0, 0, 0], 8);
  assert.deepEqual([page.inksAt(2, 60), page.inksAt(38, 60), page.inksAt(41, 60)], [[0, 255, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]);
  closeTo(page.inksAt(105, 60), [0, 0, 0, 255], 4);
  closeTo(page.inksAt(135, 60), [0, 0, 0, 0], 4);
});

test('a tiling pattern repeats its tile over the shape it fills', async () => {
  const pages = (doc) => {
    const tile = doc.context.register(doc.context.flateStream('0 0 0 1 k 0 0 5 5 re f', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }));
    return [{ content: '/Pattern cs /P0 scn 20 20 40 40 re f', resources: { Pattern: { P0: tile } } }];
  };
  const [page] = await draw(pages);
  // Tiles start at the origin of the page: a black square in the bottom left quarter of each 10 by 10 cell.
  assert.deepEqual([page.inksAt(22, 49), page.inksAt(27, 49), page.inksAt(22, 44), page.inksAt(32, 49), page.inksAt(52, 29), page.inksAt(57, 29)], [[0, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 0]]);
  // Nothing outside the shape.
  assert.deepEqual([page.inksAt(12, 49), page.inksAt(62, 49)], [[0, 0, 0, 0], [0, 0, 0, 0]]);
});

test('letters are smoothed at their edges and shapes are not', async () => {
  // The same bar twice, a quarter of a pixel off the grid: once as the glyph of a Type 3 font, once as a rectangle.
  const page = await drawOne('0 0 0 1 k BT /F1 20 Tf 20.25 20.25 Td (a) Tj ET 60.25 20.25 10 14 re f');
  const levels = (x0, x1) => {
    const found = new Set();
    for (let y = 30; y < 60; y += 1) for (let x = x0; x < x1; x += 1) found.add(page.inksAt(x, y)[3]);
    return [...found].sort((a, b) => a - b);
  };
  const glyph = levels(15, 35);
  assert.ok(glyph.includes(0) && glyph.includes(255));
  assert.ok(glyph.some((level) => level > 0 && level < 255), `the glyph has edges between paper and ink: ${glyph}`);
  assert.deepEqual(levels(55, 75), [0, 255]);
  // The glyph is 0.5 em wide and 0.7 em high: 10 by 14 points at 20 points.
  assert.deepEqual(page.inksAt(25, 45), [0, 0, 0, 255]);
});

test('text moves on by the width of each glyph, and the spacing and the leading are followed', async () => {
  // Widths are 0.6 em: at 10 points a glyph every 6 points, each 5 wide. With 2 points of character spacing, every 8.
  const page = await drawOne('0 0 0 1 k BT /F1 10 Tf 10 50 Td (aa) Tj 12 TL T* 2 Tc (aa) Tj ET');
  const row = (y) => Array.from({ length: 30 }, (_, i) => (page.inksAt(10 + i, y)[3] === 255 ? '#' : '.')).join('');
  assert.equal(row(18), '#####.#####...................');
  assert.equal(row(30), '#####...#####.................');
});

test('a page turned by /Rotate is drawn turned', async () => {
  const [page] = await draw([{ content: '0 0 0 1 k 0 0 20 10 re f', rotate: 90 }]);
  assert.deepEqual([page.width, page.height], [72, 144]);
  // Turned a quarter clockwise, the bottom left corner of the page is at the top left.
  assert.deepEqual([page.inksAt(2, 2), page.inksAt(9, 19), page.inksAt(10, 2), page.inksAt(2, 20), page.inksAt(60, 130)], [[0, 0, 0, 255], [0, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]);
});

test('an image whose filter or colour the engine does not read is refused by name', async () => {
  const withImage = (entries, samples = [0, 0, 0]) => (doc) => [{ content: '/G0 gs q 144 0 0 72 0 0 cm /Im0 Do Q', resources: { ExtGState: { G0: { ca: 0.5 } }, XObject: { Im0: image(doc, 1, 1, 'DeviceGray', samples, entries) } } }];
  await assert.rejects(draw(withImage({ Filter: 'JPXDecode' })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: image filter JPXDecode is not supported/ });
  await assert.rejects(draw(withImage({ ColorSpace: [n('Lab'), { WhitePoint: [0.96, 1, 0.82] }] })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: Lab colour space is not supported/ });
  await assert.rejects(draw(withImage({ ColorSpace: 'DeviceRGB' })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: RGB colour / });
  await assert.rejects(draw(withImage({ BitsPerComponent: 16, SMaskInData: 1 })), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: SMaskInData is not supported/ });
});

test('a fill paints every pixel it overlaps, also a hair of one, as Ghostscript does', async () => {
  // x from 10.99 to 15.99 and y from 41.99 to 52.01 on the page: columns 10 to 15, rows 41 to 52.
  const page = await drawOne('0 0 0 1 k 10.99 19.99 5 10.02 re f');
  const inked = (x, y) => page.inksAt(x, y)[3] === 255;
  assert.deepEqual([inked(10, 41), inked(15, 52), inked(15, 53)], [true, true, false]);
  assert.deepEqual([inked(9, 45), inked(16, 45), inked(10, 40), inked(10, 53)], [false, false, false, false]);
  // The same shape as a path, and as a clip, gives the same pixels.
  const path = await drawOne('0 0 0 1 k 10.99 19.99 m 15.99 19.99 l 15.99 30.01 l 10.99 30.01 l f');
  const clipped = await drawOne('0 0 0 1 k q 10.99 19.99 5 10.02 re W n 0 0 144 72 re f Q');
  assert.deepEqual([...path.data], [...page.data]);
  assert.deepEqual([...clipped.data], [...page.data]);
});

test('a filled circle has the pixels Ghostscript paints for it: curves are cut as it cuts them', async () => {
  const k = 0.5522847498307936;
  const circle = (cx, cy, r) => `${cx + r} ${cy} m ${cx + r} ${cy + k * r} ${cx + k * r} ${cy + r} ${cx} ${cy + r} c ${cx - k * r} ${cy + r} ${cx - r} ${cy + k * r} ${cx - r} ${cy} c ${cx - r} ${cy - k * r} ${cx - k * r} ${cy - r} ${cx} ${cy - r} c ${cx + k * r} ${cy - r} ${cx + r} ${cy - k * r} ${cx + r} ${cy} c f`;
  const inked = (page) => page.data.reduce((count, value, i) => count + (i % 4 === 3 && value === 255 ? 1 : 0), 0);
  // Counted from what Ghostscript draws at 72 dpi (the page is 72 high, so y 10 here is y 62 on the page).
  assert.equal(inked(await drawOne(`0 0 0 1 k ${circle(10, 62, 10)}`)), 344);
  assert.equal(inked(await drawOne(`0 0 0 1 k ${circle(30.3, 72 - 30.7, 25)}`)), 2056);
  // The same shape as a clip.
  assert.equal(inked(await drawOne(`0 0 0 1 k q ${circle(30.3, 72 - 30.7, 25).slice(0, -2)} W n 0 0 144 72 re f Q`)), 2056);
});

test('a stroked circle has the pixels Ghostscript paints: a wide line cuts the curve in more steps', async () => {
  const k = 0.5522847498307936;
  const circle = (cx, cy, r) => `${cx + r} ${cy} m ${cx + r} ${cy + k * r} ${cx + k * r} ${cy + r} ${cx} ${cy + r} c ${cx - k * r} ${cy + r} ${cx - r} ${cy + k * r} ${cx - r} ${cy} c ${cx - r} ${cy - k * r} ${cx - k * r} ${cy - r} ${cx} ${cy - r} c ${cx + k * r} ${cy - r} ${cx + r} ${cy - k * r} ${cx + r} ${cy} c S`;
  const inked = (page) => page.data.reduce((count, value, i) => count + (i % 4 === 3 && value === 255 ? 1 : 0), 0);
  // Counted from what Ghostscript draws at 72 dpi. A circle of radius 20 is 4 steps to a quarter when its line is 1.5 wide and 8 when it is 6 wide.
  assert.equal(inked(await drawOne(`0 0 0 1 K 6 w ${circle(30, 40, 20)}`)), 924);
  assert.equal(inked(await drawOne(`0 0 0 1 K 1.5 w ${circle(100, 36, 18)}`)), 320);
});

test('inside a curve the pieces of a stroke are joined the same way whatever the line join is, as in Ghostscript; at a corner the line join counts', async () => {
  const curve = (join) => `0 0 0 1 K 6 w ${join} j 30 15 m 32 8 14 45 36 26 c S`;
  assert.deepEqual([...(await drawOne(curve(0))).data], [...(await drawOne(curve(1))).data]);
  const corner = (join) => `0 0 0 1 K 6 w ${join} j 20 10 m 50 10 l 20 40 l S`;
  assert.notDeepEqual([...(await drawOne(corner(0))).data], [...(await drawOne(corner(1))).data]);
});

test('after something was painted under a soft mask and then text that is not opaque was shown, an image paints every pixel it touches', async () => {
  const pages = (doc) => {
    const group = form(doc, '1 g 0 0 144 72 re f', { Group: { S: 'Transparency', I: true, CS: 'DeviceGray' } });
    const resources = {
      XObject: { Im0: image(doc, 2, 2, 'DeviceCMYK', new Array(16).fill(255).map((value, i) => (i % 4 === 3 ? 255 : 0))) },
      ExtGState: { S: { SMask: { Type: 'Mask', S: 'Luminosity', G: group } }, N: { SMask: n('None') }, Half: { ca: 0.5 }, Full: { ca: 1 } },
    };
    const picture = 'q 20 0 0 20 40.4 20.3 cm /Im0 Do Q';
    const text = 'BT /F1 10 Tf 100 50 Td (a) Tj ET';
    return [
      // Nothing special: the pixels whose centre is inside, columns 40 to 59 and rows 32 to 51.
      { content: picture, resources },
      // Painted under the soft mask, then opaque text: nothing changes.
      { content: `/S gs 0 0 0 1 k 0 0 4 4 re f /N gs /Full gs ${text} ${picture}`, resources },
      // Painted under the soft mask, then half-transparent text: the box 40.4 to 60.4 by 31.7 to 51.7 is painted whole.
      { content: `/S gs 0 0 0 1 k 0 0 4 4 re f /N gs /Half gs ${text} /Full gs ${picture}`, resources },
      // Half-transparent text with no soft mask before it: nothing changes.
      { content: `/Half gs ${text} /Full gs ${picture}`, resources },
    ];
  };
  const [plain, opaqueText, halfText, noMask] = await draw(pages);
  const box = (page) => {
    const found = [];
    for (let y = 0; y < page.height; y += 1) for (let x = 20; x < page.width; x += 1) if (page.inksAt(x, y)[3] === 255 && x < 80 && y > 20) found.push([x, y]);
    return [found[0][0], Math.max(...found.map(([x]) => x)), found[0][1], Math.max(...found.map(([, y]) => y))];
  };
  assert.deepEqual(box(plain), [40, 59, 32, 51]);
  assert.deepEqual(box(opaqueText), [40, 59, 32, 51]);
  assert.deepEqual(box(halfText), [40, 60, 31, 51]);
  assert.deepEqual(box(noMask), [40, 59, 32, 51]);
});

test('an image has its edges cut to 1/256 of a pixel, and a centre on an edge is in (left, right] across and [top, bottom) down; a quarter turn swaps both', async () => {
  const black = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
  // Each image is 20 by 20 points with its left and top edges at the offsets: the pixel rows are counted down from the top, 72 - 10 - offset - 20.
  const placed = ['20 0 0 20 10.5 10', '20 0 0 20 10 10.5', '20 0 0 20 10.49902 10', '20 0 0 20 10.50098 10', '0 20 -20 0 30.5 10', '0 20 -20 0 30 10.5', '0 20 -20 0 30.49902 10', '0 20 -20 0 30.50098 10'];
  const pages = (doc) => placed.map((matrix) => ({ content: `q ${matrix} cm /Im0 Do Q`, resources: { XObject: { Im0: image(doc, 2, 2, 'DeviceCMYK', black) } } }));
  const extent = (page, along) => {
    const found = [];
    for (let i = 0; i < 144; i += 1) if ((along === 'x' ? page.inksAt(i, 52) : page.inksAt(20, i))[3] > 0 && (along === 'x' || i < 72)) found.push(i);
    return [found[0], found.at(-1)];
  };
  const drawn = await draw(pages);
  // Upright: a centre on the left edge is out, one on the right edge is in; a centre on the top edge is in, one on the bottom edge is out.
  assert.deepEqual(extent(drawn[0], 'x'), [11, 30]);
  assert.deepEqual(extent(drawn[1], 'y'), [41, 60]);
  // Cut to 1/256 down, so 10.49902 is 10.49609: the pixel at 10.5 is inside; 10.50098 is 10.5, and the pixel is on the edge.
  assert.deepEqual(extent(drawn[2], 'x'), [10, 29]);
  assert.deepEqual(extent(drawn[3], 'x'), [11, 30]);
  // A quarter turn: [left, right) across and (top, bottom] down.
  assert.deepEqual(extent(drawn[4], 'x'), [10, 29]);
  assert.deepEqual(extent(drawn[5], 'y'), [42, 61]);
  assert.deepEqual(extent(drawn[6], 'x'), [10, 29]);
  assert.deepEqual(extent(drawn[7], 'x'), [10, 29]);
});

test('matrices are kept as 32-bit floats, so the edge of an image that is exactly on a half pixel falls where Ghostscript puts it', async () => {
  // Chromium's scale of .23999999 at 300 dpi is a hair below one pixel: the right edge at 31.5 is 31.49999, and the pixel 31 is out.
  const black = [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255];
  const pages = (doc) => [{ content: '.23999999 0 0 -.23999999 0 50 cm q 1 0 0 1 10 10 cm 20.875 0 0 -20.5 .625 30.5 cm /Im0 Do Q', size: [100, 50], resources: { XObject: { Im0: image(doc, 2, 2, 'DeviceCMYK', black) } } }];
  const { files } = await exportAs(await x4Of(pages), 'tiff', { dpi: 300 });
  const page = await cmykPixels(files[0]);
  const found = [];
  for (let x = 0; x < page.width; x += 1) if (page.inksAt(x, 30)[3] > 0) found.push(x);
  assert.deepEqual([found[0], found.at(-1)], [11, 30]);
});
