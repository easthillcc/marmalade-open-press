// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The TrueType instruction interpreter that fits glyphs to the pixel grid: small programs on small fonts built
// here, and one page that draws a glyph with and without its program.
// The fonts have 1000 units to the em and are used at 10 pixels per em, so that 100 font units are one pixel
// and one pixel is 64 in the interpreter's 26.6 numbers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFName } from 'pdf-lib';
import { exportAs } from '../src/export.js';
import { Hinter, HintingUnsupported } from '../src/raster/hinting.js';
import { cmykPixels, x4Of } from './helpers/native.js';
import { OP, buildFont, fontOf, mdrp, mirp, push } from './helpers/truetype.js';

/** A font with one empty-looking glyph, for programs that only compute. */
const calculator = (extra = {}) => new Hinter(fontOf({ glyphs: [{ contours: [[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }]] }], cvt: [100, 200], ...extra }));
/** The stack a program leaves. */
const stackOf = (code, extra) => calculator(extra).probe(Uint8Array.from(code), 10).stack;

test('arithmetic and the stack, in 26.6 numbers', () => {
  assert.deepEqual(stackOf([...push(3, 4), OP.ADD]), [7]);
  assert.deepEqual(stackOf([...push(10, 4), OP.SUB]), [6]);
  // 2.0 times 3.0 is 6.0, and 3.0 divided by 2.0 is 1.5.
  assert.deepEqual(stackOf([...push(128, 192), OP.MUL]), [384]);
  assert.deepEqual(stackOf([...push(192, 128), OP.DIV]), [96]);
  assert.deepEqual(stackOf([...push(-5), OP.ABS, ...push(7), OP.NEG]), [5, -7]);
  assert.deepEqual(stackOf([...push(-70), OP.FLOOR, ...push(-70), OP.CEILING]), [-128, -64]);
  assert.deepEqual(stackOf([...push(70), OP.FLOOR, ...push(70), OP.CEILING]), [64, 128]);
  assert.deepEqual(stackOf([...push(3, 9), OP.MAX, ...push(3, 9), OP.MIN]), [9, 3]);
  assert.deepEqual(stackOf([...push(1, 2), OP.DUP, OP.SWAP]), [1, 2, 2]);
  assert.deepEqual(stackOf([...push(1, 2, 3), OP.ROLL]), [2, 3, 1]);
  assert.deepEqual(stackOf([...push(10, 20, 30, 3), OP.CINDEX]), [10, 20, 30, 10]);
  assert.deepEqual(stackOf([...push(10, 20, 30, 3), OP.MINDEX]), [20, 30, 10]);
  assert.deepEqual(stackOf([...push(5, 6), OP.DEPTH, OP.CLEAR, OP.DEPTH]), [0]);
  assert.deepEqual(stackOf([...push(5, 6), OP.POP]), [5]);
});

test('comparisons, logic and parity', () => {
  assert.deepEqual(stackOf([...push(1, 2), OP.LT, ...push(2, 2), OP.LTEQ, ...push(2, 1), OP.GT, ...push(1, 1), OP.GTEQ]), [1, 1, 1, 1]);
  assert.deepEqual(stackOf([...push(4, 4), OP.EQ, ...push(4, 5), OP.NEQ, ...push(4, 5), OP.EQ]), [1, 1, 0]);
  assert.deepEqual(stackOf([...push(1, 0), OP.AND, ...push(1, 0), OP.OR, ...push(0), OP.NOT]), [0, 1, 1]);
  // A distance of one pixel is odd, of two pixels even.
  assert.deepEqual(stackOf([OP.RTG, ...push(64), OP.ODD, ...push(128), OP.ODD, ...push(128), OP.EVEN]), [1, 0, 1]);
});

test('the rounding states', () => {
  const round = (state, value) => stackOf([...(Array.isArray(state) ? state : [state]), ...push(value), OP.ROUND0])[0];
  assert.equal(round(OP.RTG, 70), 64);
  assert.equal(round(OP.RTG, 96), 128);
  assert.equal(round(OP.RTG, -70), -64);
  assert.equal(round(OP.RTHG, 70), 96);
  assert.equal(round(OP.RTDG, 70), 64);
  assert.equal(round(OP.RTDG, 80), 96);
  assert.equal(round(OP.RDTG, 127), 64);
  assert.equal(round(OP.RUTG, 65), 128);
  assert.equal(round(OP.ROFF, 70), 70);
  // SROUND: a period of two pixels (bits 7-6 = 2), no phase, a threshold of a half period (bits 3-0 = 8).
  assert.equal(round([...push(0x88), OP.SROUND], 100), 128);
  assert.equal(round([...push(0x88), OP.SROUND], 60), 0);
});

test('storage, control values, the size and GETINFO', () => {
  assert.deepEqual(stackOf([...push(2, 77), OP.WS, ...push(2), OP.RS]), [77]);
  assert.deepEqual(stackOf([...push(0, 99), OP.WCVTP, ...push(0), OP.RCVT]), [99]);
  // The control values are scaled from font units: 100 units at 10 pixels per em is one pixel.
  assert.deepEqual(stackOf([...push(0), OP.RCVT, ...push(1), OP.RCVT]), [64, 128]);
  assert.deepEqual(stackOf([OP.MPPEM]), [10]);
  assert.deepEqual(stackOf([...push(1), OP.GETINFO]), [35]);
});

test('functions, loops over a function and instruction definitions', () => {
  const double = [...push(0), OP.FDEF, OP.DUP, OP.ADD, OP.ENDF];
  assert.deepEqual(stackOf([...double, ...push(21, 0), OP.CALL]), [42]);
  assert.deepEqual(stackOf([...double, ...push(5, 3, 0), OP.LOOPCALL]), [40]);
  // An unused opcode that the program defines itself.
  assert.deepEqual(stackOf([...push(0x83), OP.IDEF, ...push(99), OP.ENDF, 0x83]), [99]);
});

test('jumps and conditions', () => {
  assert.deepEqual(stackOf([...push(1), OP.IF, ...push(10), OP.ELSE, ...push(20), OP.EIF]), [10]);
  assert.deepEqual(stackOf([...push(0), OP.IF, ...push(10), OP.ELSE, ...push(20), OP.EIF]), [20]);
  // Nested: the inner condition is false, and its ELSE is not the outer one.
  assert.deepEqual(stackOf([...push(1), OP.IF, ...push(0), OP.IF, ...push(1), OP.ELSE, ...push(2), OP.EIF, OP.ELSE, ...push(3), OP.EIF]), [2]);
  // 0xB0 pushes one byte; JMPR counts from itself, here over one push.
  assert.deepEqual(stackOf([0xb0, 3, OP.JMPR, 0xb0, 7, 0xb0, 9]), [9]);
  assert.deepEqual(stackOf([0xb0, 3, 0xb0, 1, OP.JROT, 0xb0, 7, 0xb0, 9]), [9]);
  assert.deepEqual(stackOf([0xb0, 3, 0xb0, 0, OP.JROT, 0xb0, 7, 0xb0, 9]), [7, 9]);
  assert.deepEqual(stackOf([0xb0, 3, 0xb0, 0, OP.JROF, 0xb0, 7, 0xb0, 9]), [9]);
});

test('a bad program is stopped: the budget, the bounds, a jump out of the code', () => {
  assert.throws(() => stackOf([0xb8, 0xff, 0xfd, OP.JMPR]), /budget/);
  assert.throws(() => stackOf([OP.ADD]), /underflow/);
  assert.throws(() => stackOf([0x40, 100, ...new Array(100).fill(1)], { maxStack: 4 }), /overflow/);
  assert.throws(() => stackOf([...push(1000), OP.RS]), /RS out of range/);
  assert.throws(() => stackOf([...push(1000), OP.RCVT]), /RCVT out of range/);
  assert.throws(() => stackOf([...push(1000), OP.JMPR]), /jump/);
  assert.throws(() => stackOf([...push(7), OP.CALL]), /not defined/);
  assert.throws(() => stackOf([...push(0), OP.JMPR]), /jump/);
  // Code that stops in the middle of an instruction.
  assert.throws(() => stackOf([0xb1, 1]), /past the end/);
});

test('an instruction that is not defined makes the whole font unhinted', () => {
  const hinter = calculator();
  assert.throws(() => hinter.probe(Uint8Array.from([0x83]), 10), HintingUnsupported);
});

/** The x coordinates, in pixels, of the points of the first contour. */
const xsOf = (contours) => contours[0].map((point) => point.x);
const ysOf = (contours) => contours[0].map((point) => point.y);

/** A stem 5.2 pixels wide at 10 pixels per em, from x = 10.4, 3 pixels high. */
const STEM = [[{ x: 1040, y: 0 }, { x: 1040, y: 300 }, { x: 1560, y: 300 }, { x: 1560, y: 0 }]];
/** The hinter of a font whose one glyph is the stem with a program. */
const stemWith = (instructions, extra = {}) => new Hinter(fontOf({ glyphs: [{ contours: STEM, instructions }], cvt: [500, 1580], ...extra }));
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1 / 32, `${what}: ${actual} is not ${expected}`);

test('a glyph with no program is only scaled', () => {
  const xs = xsOf(stemWith([]).hintedContours(0, 10));
  near(xs[0], 10.4, 'left'); near(xs[2], 15.6, 'right');
});

test('MDAP puts a point on the grid and IUP carries the rest of the contour', () => {
  // Along x: touch point 0 and round it; point 0 is the only touched point, so the others follow it.
  const xs = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, OP.IUPx, OP.IUPy]).hintedContours(0, 10));
  near(xs[0], 10, 'rounded'); near(xs[1], 10, 'follows'); near(xs[2], 15.6 - 0.4, 'follows by the same distance');
  // MDAP[0] touches without moving.
  near(xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP0]).hintedContours(0, 10))[0], 10.4, 'not moved');
});

test('MDRP keeps or rounds the distance from the reference point', () => {
  // The right side, measured from the rounded left side: 5.2 pixels, rounded to 5.
  const rounded = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2), mdrp(true, false, true), OP.IUPx]).hintedContours(0, 10));
  near(rounded[0], 10, 'left'); near(rounded[2], 15, 'right'); near(rounded[3], 15, 'the point under it follows');
  // Without rounding the distance is the original one.
  const kept = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2), mdrp(true, false, false), OP.IUPx]).hintedContours(0, 10));
  near(kept[2] - kept[0], 5.2, 'distance kept');
  // The minimum distance raises a distance that is smaller.
  const minimum = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2), mdrp(true, true, false), OP.IUPx], {}).hintedContours(0, 10));
  near(minimum[2] - minimum[0], 5.2, 'larger than the minimum stays');
});

test('MIRP takes the distance from a control value, with the cut-in', () => {
  // The control value is 5 pixels, the stem 5.2: within the cut-in, so the control value rounds to 5.
  const rounded = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2, 0), mirp(false, false, true), OP.IUPx]).hintedContours(0, 10));
  near(rounded[2] - rounded[0], 5, 'control value');
  // Not rounded: the control value as it is, whatever the outline says.
  const exact = xsOf(stemWith([OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2, 0), mirp(false, false, false), OP.IUPx], { cvt: [380, 1580] }).hintedContours(0, 10));
  near(exact[2] - exact[0], 3.8, 'unrounded control value');
  // A cut-in of nothing: a control value that differs from the outline is not trusted, and the outline's distance is rounded.
  const distrusted = xsOf(stemWith([...push(0), OP.SCVTCI, OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2, 0), mirp(false, false, true), OP.IUPx], { cvt: [380, 1580] }).hintedContours(0, 10));
  near(distrusted[2] - distrusted[0], 5, 'distance of the outline, rounded');
});

test('MIAP puts a point at a control value, rounded or not', () => {
  // 15.8 pixels; the point is at 15.6, within the cut-in.
  near(xsOf(stemWith([OP.SVTCAx, ...push(2, 1), OP.MIAP0, OP.IUPx]).hintedContours(0, 10))[2], 15.8, 'as it is');
  near(xsOf(stemWith([OP.SVTCAx, ...push(2, 1), OP.MIAP1, OP.IUPx]).hintedContours(0, 10))[2], 16, 'rounded');
});

test('IUP puts untouched points between the touched ones in proportion', () => {
  // Three points on a line at 0, 5 and 10 pixels. Point 2 is touched where it is, point 0 is moved a pixel.
  const font = new Hinter(fontOf({
    glyphs: [{ contours: [[{ x: 0, y: 0 }, { x: 500, y: 100 }, { x: 1000, y: 0 }]], instructions: [OP.SVTCAx, ...push(2), OP.MDAP0, ...push(0, 64), OP.SHPIX, OP.IUPx] }],
  }));
  const xs = xsOf(font.hintedContours(0, 10));
  near(xs[0], 1, 'moved'); near(xs[2], 10, 'touched'); near(xs[1], 5.5, 'in proportion');
  // Untouched in y: nothing moved.
  assert.deepEqual(ysOf(font.hintedContours(0, 10)).map((y) => Math.round(y * 100) / 100), [0, 1, 0]);
});

test('DELTAP moves a point at one size only, DELTAC changes a control value', () => {
  // The argument 0x18: one size above the delta base of 9, which is 10, and one step of an eighth of a pixel.
  const program = [OP.SVTCAx, ...push(0x18, 0, 1), OP.DELTAP1];
  near(xsOf(stemWith(program).hintedContours(0, 10))[0], 10.4 + 0.125, 'at 10 pixels per em');
  near(xsOf(stemWith(program).hintedContours(0, 12))[0], 12.48, 'at another size');
  const deltaC = calculator().probe(Uint8Array.from([...push(0x18, 0, 1), OP.DELTAC1, ...push(0), OP.RCVT]), 10);
  assert.deepEqual(deltaC.stack, [64 + 8]);
});

test('a font whose own program leaves the control values and the grid state to its glyphs', () => {
  // The control program sets the cut-in and a control value; the glyph then reads what it left.
  const font = new Hinter(fontOf({
    glyphs: [{ contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2, 0), mirp(false, false, true), OP.IUPx] }],
    cvt: [500],
    prep: [...push(0, 700), OP.WCVTP],
  }));
  // The control program wrote 700 (about 10.9 pixels) into the control value, and it is far outside the cut-in of the outline.
  near(xsOf(font.hintedContours(0, 10))[2] - xsOf(font.hintedContours(0, 10))[0], 5, 'the outline rounded, the control value distrusted');
});

test('a composite glyph: its parts are fitted, then its own program', () => {
  const font = new Hinter(fontOf({
    glyphs: [
      { contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, OP.IUPx] },
      { parts: [{ glyph: 0, dx: 0, dy: 0 }, { glyph: 0, dx: 1000, dy: 0 }] },
    ],
  }));
  const xs = xsOf(font.hintedContours(1, 10));
  // The first part has its left side on 10, the second part, moved by ten pixels, on 20.
  near(xs[0], 10, 'first part');
  const second = font.hintedContours(1, 10)[1].map((point) => point.x);
  near(second[0], 20, 'second part');
});

test('a font that cannot be hinted at all is reported, and one bad glyph falls back alone', () => {
  const unsupported = new Hinter(fontOf({ glyphs: [{ contours: STEM, instructions: [0x83] }] }));
  assert.throws(() => unsupported.hintedContours(0, 10), HintingUnsupported);
  // The font stays unsupported: every later call says so at once.
  assert.throws(() => unsupported.hintedContours(0, 12), HintingUnsupported);
  // A glyph that pops from an empty stack is drawn as it is, and counted.
  const oneBad = new Hinter(fontOf({ glyphs: [{ contours: STEM, instructions: [OP.ADD] }] }));
  assert.equal(oneBad.hintedContours(0, 10), null);
  assert.equal(oneBad.glyphFallbacks, 1);
});

test('a control program that sets INSTCTRL to switch the glyph programs off leaves the glyphs as scaled', () => {
  const font = new Hinter(fontOf({
    glyphs: [{ contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, OP.IUPx] }],
    prep: [...push(1, 1), 0x8e],
  }));
  assert.equal(font.hintedContours(0, 10), null);
});

/** A document with a Type 0 font over the file given, and the glyph 0 drawn at x = 20 in a 10 point size, or as `placement` says. */
function pageWithFont(fontFile, placement = '20 30 Td') {
  return x4Of(async (doc) => {
    const { context } = doc;
    const file = context.register(context.flateStream(fontFile, { Length1: fontFile.length }));
    const descriptor = context.register(context.obj({ Type: 'FontDescriptor', FontName: 'Tiny', Flags: 4, FontBBox: [0, 0, 1000, 1000], ItalicAngle: 0, Ascent: 1000, Descent: 0, CapHeight: 700, StemV: 80, FontFile2: file }));
    const cid = context.register(context.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'Tiny', CIDSystemInfo: { Registry: 'Adobe', Ordering: 'Identity', Supplement: 0 }, FontDescriptor: descriptor, DW: 1000 }));
    const font = context.register(context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'Tiny', Encoding: PDFName.of('Identity-H'), DescendantFonts: [cid] }));
    return [{ content: `0 0 0 1 k BT /F2 10 Tf ${placement} <0000> Tj ET`, resources: { Font: { F2: font } } }];
  });
}

/** The black ink of the row of pixels 31 rows up the page, from x = 28 to 38. */
async function rowOfInk(fontFile, placement) {
  const { files } = await exportAs(await pageWithFont(fontFile, placement), 'tiff', { dpi: 72 });
  const pixels = await cmykPixels(files[0]);
  const row = pixels.height - 31;
  return Array.from({ length: 10 }, (_, i) => pixels.inksAt(28 + i, row)[3]);
}

test('a glyph is drawn from its fitted outline, which differs from the plain outline', async () => {
  const description = { glyphs: [{ contours: STEM, instructions: [] }], flags: 0 };
  const plain = await rowOfInk(buildFont(description));
  // The stem runs from 30.4 to 35.6: the first and the last pixel are partly covered.
  assert.ok(plain[2] > 120 && plain[2] < 180, `partly covered, ${plain[2]}`);
  assert.equal(plain[3], 255);
  const fitted = await rowOfInk(buildFont({ glyphs: [{ contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2), mdrp(true, false, true), OP.IUPx, OP.IUPy] }] }));
  // Fitted, the stem is five whole pixels, from 30 to 35.
  assert.deepEqual(fitted.slice(2, 7), [255, 255, 255, 255, 255]);
  assert.equal(fitted[7], 0);
  assert.equal(fitted[1], 0);
});

test('sheared text is fitted like upright text; stretched text is not', async () => {
  const font = buildFont({ glyphs: [{ contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, ...push(2), mdrp(true, false, true), OP.IUPx, OP.IUPy] }] });
  // The row is the pixel row from 30 to 31 up the page. A shear of a quarter moves the stem by an eighth of a pixel there.
  // Fitted, the stem is from 30 to 35 before the shear, so the first pixel is covered by seven eighths.
  const sheared = await rowOfInk(font, '1 0 0.25 1 20 30 Tm');
  assert.ok(sheared[2] > 210 && sheared[2] < 235, `fitted and sheared, ${sheared[2]}`);
  // Stretched twice across, the stem is from 40.8 to 51.2 and is not fitted: the first pixel is covered by a fifth.
  const stretched = (await exportAs(await pageWithFont(font, '2 0 0 1 20 30 Tm'), 'tiff', { dpi: 72 })).files[0];
  const pixels = await cmykPixels(stretched);
  const ink = pixels.inksAt(40, pixels.height - 31)[3];
  assert.ok(ink > 40 && ink < 65, `stretched and not fitted, ${ink}`);
});

test('a font with a program the interpreter cannot run is drawn from its plain outline, and the page still draws', async () => {
  const plain = await rowOfInk(buildFont({ glyphs: [{ contours: STEM, instructions: [] }] }));
  const broken = await rowOfInk(buildFont({ glyphs: [{ contours: STEM, instructions: [0x83] }] }));
  // The same stem, to within the rounding of the outline to 64ths of a pixel.
  assert.ok(broken.every((ink, i) => Math.abs(ink - plain[i]) <= 3), `${broken} is not ${plain}`);
  assert.ok(broken[2] > 120 && broken[2] < 180, 'the edge pixel is partly covered: the stem was not fitted');
});

test('hinting does not change which plate black text is on', async () => {
  const { files } = await exportAs(await pageWithFont(buildFont({ glyphs: [{ contours: STEM, instructions: [OP.SVTCAx, ...push(0), OP.MDAP1, OP.IUPx] }] })), 'tiff', { dpi: 72 });
  const pixels = await cmykPixels(files[0]);
  const inks = pixels.inksAt(32, pixels.height - 31);
  assert.deepEqual(inks, [0, 0, 0, 255]);
});

test('a glyph origin is put on a whole pixel after it is rounded to 1/256 of a pixel, as Ghostscript does', async () => {
  const { wholePixel } = await import('../src/raster/raster.js');
  assert.equal(wholePixel(206.4999914), 207);
  assert.equal(wholePixel(1225.49994894), 1226);
  assert.equal(wholePixel(206.4960), 206);
  assert.equal(wholePixel(206.5), 207);
  assert.equal(wholePixel(206.2), 206);
});
