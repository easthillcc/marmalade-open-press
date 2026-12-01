// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The pieces of the native engine that are easy to get wrong, each on its own: the fill rule at the edge of a
// pixel, the outline of a stroke, the stream filters, the PDF functions, the blend modes, the lexer, the JPEG
// decoder and the TIFF writer.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { PDFContext, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import { BLEND_MODES, blendCmyk } from '../src/raster/blend.js';
import { RasterError } from '../src/raster/error.js';
import { adjustedThickness, coverPolygons, coverSpan, fillPolygons, fillPolygonsFine, flatten, snapStrokeBody, strokePolygons, touchSpan } from '../src/raster/geom.js';
import { decodeJpeg } from '../src/raster/jpeg.js';
import { parseContent } from '../src/raster/lexer.js';
import { makeFunction } from '../src/raster/pdffn.js';
import { decodeStream } from '../src/raster/pdfutil.js';
import { writeTiff } from '../src/raster/tiff.js';
import { cmykPixels, profile, tiffTags } from './helpers/native.js';

const context = PDFContext.create();
const BOUNDS = { x0: -100, y0: -100, x1: 100, y1: 100 };
const IDENTITY = [1, 0, 0, 1, 0, 0];

/** A closed polygon from its corners. */
const polygon = (...points) => ({ points, closed: true });
/** A rectangle as a polygon, corner by corner. */
const rectangle = (x0, y0, x1, y1) => polygon(x0, y0, x1, y0, x1, y1, x0, y1);

/** The coverage of a device pixel in a mask, 0 when the pixel is outside it. */
function at(mask, x, y) {
  if (mask === null || x < mask.x0 || y < mask.y0 || x >= mask.x0 + mask.width || y >= mask.y0 + mask.height) return 0;
  return mask.data[(y - mask.y0) * mask.width + (x - mask.x0)];
}

/** The pixels of a mask that are not empty, as 'x,y' text, sorted. */
function painted(mask) {
  const found = [];
  for (let y = mask.y0; y < mask.y0 + mask.height; y += 1) for (let x = mask.x0; x < mask.x0 + mask.width; x += 1) if (at(mask, x, y)) found.push(`${x},${y}`);
  return found;
}

/** Every pixel of the rectangle from x0, y0 up to, and not with, x1, y1. */
function block(x0, y0, x1, y1) {
  const found = [];
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) found.push(`${x},${y}`);
  return found;
}

// ---------- The fill rule

test('a span paints the pixels that hold one of its sample points, which stand at 1/32, 3/32 and so on of a pixel', () => {
  // The last sample point of pixel 10 is at 10.96875.
  assert.deepEqual(touchSpan(10.96, 12), [10, 12]);
  assert.deepEqual(touchSpan(10.97, 12), [11, 12]);
  // The first sample point of pixel 12 is at 12.03125.
  assert.deepEqual(touchSpan(10, 12.03), [10, 12]);
  assert.deepEqual(touchSpan(10, 12.04), [10, 13]);
  // Whole pixels are those pixels.
  assert.deepEqual(touchSpan(10, 12), [10, 12]);
  assert.deepEqual(touchSpan(-3, -1), [-3, -1]);
});

test('a shape paints a pixel in full when one of the 16 sample lines of its row is inside, and not otherwise', () => {
  // From 5.96 down to 7.03: the last sample line of row 5 (5.96875) is inside, the first of row 7 (7.03125) is not.
  const mask = fillPolygons([rectangle(2.5, 5.96, 8.5, 7.03)], false, BOUNDS, 'touch');
  assert.deepEqual(painted(mask), block(2, 5, 9, 7));
  assert.ok(mask.data.every((value) => value === 0 || value === 255));
  // From 5.97 the last sample line of row 5 is outside: the row is not painted.
  assert.deepEqual(painted(fillPolygons([rectangle(2.5, 5.97, 8.5, 7.03)], false, BOUNDS, 'touch')), block(2, 6, 9, 7));
  // To 7.04 the first sample line of row 7 is inside.
  assert.deepEqual(painted(fillPolygons([rectangle(2.5, 5.97, 8.5, 7.04)], false, BOUNDS, 'touch')), block(2, 6, 9, 8));
});

test('a span paints every pixel that holds any part of it, with its ends taken to 1/256 of a pixel', () => {
  // 10.99 is far inside pixel 10, and 12.01 is just inside pixel 12: both are painted, as Ghostscript does.
  assert.deepEqual(coverSpan(10.99, 12.01), [10, 13]);
  assert.deepEqual(coverSpan(10, 12), [10, 12]);
  // Less than half of 1/256 past a pixel line is on the line; half of it is past.
  assert.deepEqual(coverSpan(10, 12 + 0.4 / 256), [10, 12]);
  assert.deepEqual(coverSpan(10, 12 + 0.5 / 256), [10, 13]);
  assert.deepEqual(coverSpan(10 - 0.4 / 256, 12), [10, 12]);
  assert.deepEqual(coverSpan(10 - 1 / 256, 12), [9, 12]);
  // A span with no width paints the pixel it starts in.
  assert.deepEqual(coverSpan(10.5, 10.5), [10, 11]);
  assert.deepEqual(coverSpan(11, 11), [11, 12]);
});

test('a shape paints every pixel it overlaps: a thin end of a triangle and a sliver of a row are not lost', () => {
  // The rectangle goes from 5.99 to 7.01: three rows.
  assert.deepEqual(painted(coverPolygons([rectangle(2.5, 5.99, 8.5, 7.01)], false, BOUNDS)), block(2, 5, 9, 8));
  // The tip of a triangle that reaches 0.01 into row 7 paints a pixel there, though no sample line of that row is inside.
  const tip = coverPolygons([polygon(2, 4, 6, 4, 4, 7.01)], false, BOUNDS);
  assert.deepEqual(painted(tip).filter((pixel) => pixel.endsWith(',7')), ['3,7', '4,7']);
  // Whole pixels are those pixels.
  assert.deepEqual(painted(coverPolygons([rectangle(2, 5, 9, 7)], false, BOUNDS)), block(2, 5, 9, 7));
});

test('two triangles that share a slanted edge, and a shape that crosses itself, paint by the same rule', () => {
  const lower = coverPolygons([polygon(0, 0, 8, 8, 0, 8)], false, BOUNDS);
  const upper = coverPolygons([polygon(0, 0, 8, 0, 8, 8)], false, BOUNDS);
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) assert.ok(at(lower, x, y) || at(upper, x, y), `${x},${y}`);
  // A bow tie: the winding is 1 on one side of the crossing and -1 on the other, and both are inside for the nonzero rule.
  // Above and below the crossing the middle is outside, and the row of the crossing is all painted.
  const bowTie = coverPolygons([polygon(0, 0, 8, 8, 8, 0, 0, 8)], false, BOUNDS);
  assert.deepEqual([at(bowTie, 1, 4), at(bowTie, 6, 4), at(bowTie, 4, 1), at(bowTie, 4, 3)], [255, 255, 0, 255]);
});

test('a shape on whole pixels paints those pixels and no row or column more, also when rounding left it a hair off', () => {
  assert.deepEqual(painted(fillPolygons([rectangle(2, 5, 9, 7)], false, BOUNDS, 'touch')), block(2, 5, 9, 7));
  // 4.99999 and 7.00001 are 5 and 7 written in points and brought back: no row 4, no row 7.
  const nearly = fillPolygons([rectangle(1.99999, 4.99999, 9.00001, 7.00001)], false, BOUNDS, 'touch');
  assert.deepEqual(painted(nearly), block(2, 5, 9, 7));
  assert.deepEqual([nearly.x0, nearly.y0, nearly.width, nearly.height], [2, 5, 7, 2]);
});

test('a slanted edge paints every pixel it touches, so two shapes that share it leave no gap', () => {
  // A square cut along its diagonal into two triangles. Together they paint the whole square.
  const lower = fillPolygons([polygon(0, 0, 8, 8, 0, 8)], false, BOUNDS, 'touch');
  const upper = fillPolygons([polygon(0, 0, 8, 0, 8, 8)], false, BOUNDS, 'touch');
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) assert.ok(at(lower, x, y) || at(upper, x, y), `${x},${y}`);
  // And each paints the pixels on the diagonal.
  for (let i = 0; i < 8; i += 1) assert.deepEqual([at(lower, i, i), at(upper, i, i)], [255, 255]);
});

test('the coverage of a pixel is the share of it the shape covers, for text', () => {
  const mask = fillPolygons([rectangle(2.5, 5, 8.25, 6)], false, BOUNDS, 'coverage');
  assert.deepEqual([...mask.data], [128, 255, 255, 255, 255, 255, 64]);
  assert.deepEqual([mask.x0, mask.y0, mask.width, mask.height], [2, 5, 7, 1]);
  // Half a row down: half the sample lines.
  assert.deepEqual([...fillPolygons([rectangle(2, 5, 4, 5.5)], false, BOUNDS, 'coverage').data], [128, 128]);
});

test('the nonzero rule fills a shape inside a shape drawn the same way round, and the even-odd rule leaves it empty', () => {
  const nested = () => [rectangle(0, 0, 10, 10), rectangle(3, 3, 7, 7)];
  assert.equal(at(fillPolygons(nested(), false, BOUNDS, 'touch'), 5, 5), 255);
  assert.equal(at(fillPolygons(nested(), true, BOUNDS, 'touch'), 5, 5), 0);
  assert.equal(at(fillPolygons(nested(), true, BOUNDS, 'touch'), 1, 1), 255);
  // Drawn the other way round, the inner shape is a hole for both rules.
  const hole = [rectangle(0, 0, 10, 10), polygon(3, 3, 3, 7, 7, 7, 7, 3)];
  assert.equal(at(fillPolygons(hole, false, BOUNDS, 'touch'), 5, 5), 0);
});

test('nothing is painted outside the bounds, and a shape with nothing inside them gives no mask', () => {
  const bounds = { x0: 0, y0: 0, x1: 4, y1: 4 };
  assert.deepEqual(painted(fillPolygons([rectangle(-5, 2, 50, 3)], false, bounds, 'touch')), block(0, 2, 4, 3));
  assert.equal(fillPolygons([rectangle(10, 10, 12, 12)], false, bounds, 'touch'), null);
  assert.equal(fillPolygons([], false, bounds, 'touch'), null);
});

test('the glyphs of a Type 3 font get the share of their 16 finer pixels that are painted', () => {
  // A bar from 1.5 to 3 across: half of pixel 1, all of pixel 2.
  const mask = fillPolygonsFine([rectangle(1.5, 0, 3, 1)], false, BOUNDS);
  assert.deepEqual([at(mask, 0, 0), at(mask, 1, 0), at(mask, 2, 0), at(mask, 3, 0)], [0, 128, 255, 0]);
});

test('a curve is made of straight pieces that end where the curve ends', () => {
  const [curve] = flatten([['m', 0, 0], ['c', 0, 10, 10, 10, 10, 0], ['h']], [2, 0, 0, 2, 5, 5]);
  assert.equal(curve.closed, true);
  assert.deepEqual(curve.points.slice(0, 2), [5, 5]);
  assert.deepEqual(curve.points.slice(-2), [25, 5]);
  // The middle of this curve is at 5, 7.5 before the matrix.
  const middle = curve.points.length / 2 - 1;
  assert.ok(Math.abs(curve.points[middle - (middle % 2)] - 15) < 2);
  assert.ok(curve.points.length >= 6);
});

test('a fill cuts a curve into 2^k equal steps, k as small as Ghostscript keeps the curve within a pixel, and turns along the end legs', () => {
  const quarter = (radius) => {
    const leg = 0.5522847498307936 * radius;
    return [['m', radius, 0], ['c', radius, leg, leg, radius, 0, radius]];
  };
  // Measured: a quarter circle of radius 80 is 8 steps, one of 100 is 16, one of 300 is 16 and one of 400 is 32.
  const steps = (radius) => flatten(quarter(radius), IDENTITY, true)[0].points.length / 2 - 3;
  assert.deepEqual([4, 12, 25, 80, 95, 100, 300, 400].map(steps), [2, 4, 8, 8, 8, 16, 16, 32]);
  // The polygon leaves the start along the first control leg, a quarter of a step in, and arrives along the last one.
  const points = flatten(quarter(100), IDENTITY, true)[0].points;
  // 16 steps: 3/4 of 1/16 of the leg, which is 55.2 long.
  assert.ok(Math.abs(points[3] - (55.22847498307936 * 0.75) / 16) < 1e-9 * 100 && points[2] === 100);
  assert.deepEqual(points.slice(-2), [0, 100]);
});

// ---------- Strokes

/** The stroke of a line that goes right to 20, 20 and then down, 8 wide, filled as the engine fills shapes. */
function corner(join, miter = 10) {
  const path = [{ points: [0, 20, 20, 20, 20, 40], closed: false }];
  return fillPolygons(strokePolygons(path, IDENTITY, { width: 8, cap: 0, join, miter, dash: [], phase: 0 }), false, BOUNDS, 'touch');
}

test('a stroke is as wide as its line width, on both sides of the path', () => {
  const mask = corner(0);
  assert.deepEqual([at(mask, 10, 15), at(mask, 10, 16), at(mask, 10, 23), at(mask, 10, 24)], [0, 255, 255, 0]);
  assert.deepEqual([at(mask, 15, 30), at(mask, 16, 30), at(mask, 23, 30), at(mask, 24, 30)], [0, 255, 255, 0]);
  // Butt caps: the stroke ends where the path ends.
  assert.equal(mask.x0, 0);
  assert.equal(mask.y0 + mask.height, 40);
});

test('a join is on the outer side of the turn: a miter fills the corner, a bevel cuts it, a round join rounds it', () => {
  // The outer corner is the square from 20, 16 to 24, 20.
  const miter = corner(0);
  assert.deepEqual(block(20, 16, 24, 20).map((pixel) => at(miter, ...pixel.split(',').map(Number))), new Array(16).fill(255));
  const bevel = corner(2);
  assert.deepEqual([at(bevel, 23, 16), at(bevel, 22, 17), at(bevel, 21, 18), at(bevel, 20, 19)], [0, 0, 255, 255]);
  const round = corner(1);
  assert.deepEqual([at(round, 23, 16), at(round, 22, 17), at(round, 21, 18)], [0, 255, 255]);
  // A miter longer than the limit allows becomes a bevel: here it is 1.41 times the line width.
  assert.equal(at(corner(0, 1.4), 23, 16), 0);
  assert.equal(at(corner(0, 1.5), 23, 16), 255);
  // Nothing sticks out on the inner side, whatever the join.
  for (const mask of [miter, bevel, round]) assert.deepEqual([at(mask, 15, 24), at(mask, 14, 25), at(mask, 12, 27)], [0, 0, 0]);
});

test('stroke adjustment puts the long edges of a straight body on pixel edges, and leaves a slanted body alone', () => {
  // A horizontal body 3.125 pixels thick around 454.51: four whole rows, 453 to 456.
  const horizontal = snapStrokeBody([10, 452.9475, 90, 452.9475, 90, 456.0725, 10, 456.0725]);
  assert.deepEqual(horizontal, [10, 453, 90, 453, 90, 457, 10, 457]);
  // The same body a tenth of a pixel lower keeps its four rows.
  assert.deepEqual(snapStrokeBody([10, 453.0475, 90, 453.0475, 90, 456.1725, 10, 456.1725]), [10, 453, 90, 453, 90, 457, 10, 457]);
  // A vertical body: the x values move, the y values stay.
  assert.deepEqual(snapStrokeBody([20.2, 5, 20.2, 50, 22.4, 50, 22.4, 5]), [20, 5, 20, 50, 23, 50, 23, 5]);
  // Slanted: returned as it is.
  const slanted = [0, 0, 10, 1, 10, 3, 0, 2];
  assert.equal(snapStrokeBody(slanted), slanted);
  // strokePolygons applies it to the bodies only when asked.
  const path = [{ points: [10, 454.51, 90, 454.51], closed: false }];
  const line = { width: 3.125, cap: 0, join: 0, miter: 10, dash: [], phase: 0 };
  const rows = (polygons) => [Math.min(...polygons[0].points.filter((_, i) => i % 2 === 1)), Math.max(...polygons[0].points.filter((_, i) => i % 2 === 1))];
  assert.deepEqual(rows(strokePolygons(path, [1, 0, 0, 1, 0, 0], { ...line, adjust: true })), [453, 457]);
  assert.deepEqual(rows(strokePolygons(path, [1, 0, 0, 1, 0, 0], line)), [452.9475, 456.0725]);
});

test('an adjusted line is the width rounded plus one pixel thick, and a line thinner than a pixel is one pixel, as Ghostscript draws them', () => {
  // Measured on Ghostscript for widths from 0.1 to 12 pixels: the thickness changes at 1, 1.5, 2.5, 3.5 and so on.
  const measured = [[0.2, 1], [0.99, 1], [1, 2], [1.49, 2], [1.5, 3], [1.5625, 3], [2, 3], [2.49, 3], [2.5, 4], [3.125, 4], [4, 5], [6.25, 7], [9.375, 10]];
  for (const [width, pixels] of measured) assert.equal(adjustedThickness(width), pixels, `${width}`);
  // The centre decides where they lie: an even thickness has a pixel edge at the nearest whole number to the centre, an odd one is centred on the pixel.
  const rows = (centre, width) => { const [, low, , , , high] = snapStrokeBody([0, centre - width / 2, 9, centre - width / 2, 9, centre + width / 2, 0, centre + width / 2]); return [low, high]; };
  assert.deepEqual(rows(10.3, 1), [9, 11]);
  assert.deepEqual(rows(10.5, 1), [10, 12]);
  assert.deepEqual(rows(10.9, 2), [9, 12]);
  assert.deepEqual(rows(10.0, 2), [9, 12]);
  assert.deepEqual(rows(10.49, 3), [8, 12]);
  assert.deepEqual(rows(10.5, 3), [9, 13]);
  assert.deepEqual(rows(10.95, 0.2), [10, 11]);
  // Without stroke adjustment only a body thinner than a pixel is moved.
  assert.deepEqual(snapStrokeBody([0, 9.8, 9, 9.8, 9, 10.2, 0, 10.2], false), [0, 10, 9, 10, 9, 11, 0, 11]);
  const thick = [0, 9.2, 9, 9.2, 9, 10.7, 0, 10.7];
  assert.equal(snapStrokeBody(thick, false), thick);
});

test('a turn to the other side puts the join on the other side', () => {
  // Right, then up: the outer corner is now below the turn.
  const path = [{ points: [0, 20, 20, 20, 20, 0], closed: false }];
  const mask = fillPolygons(strokePolygons(path, IDENTITY, { width: 8, cap: 0, join: 0, miter: 10, dash: [], phase: 0 }), false, BOUNDS, 'touch');
  assert.deepEqual([at(mask, 23, 23), at(mask, 20, 20), at(mask, 15, 15)], [255, 255, 0]);
});

test('caps: a butt cap ends at the end of the path, a square cap half a line width further, and a point is a dot only with a cap', () => {
  const line = (cap) => fillPolygons(strokePolygons([{ points: [4, 2, 8, 2], closed: false }], IDENTITY, { width: 2, cap, join: 0, miter: 10, dash: [], phase: 0 }), false, BOUNDS, 'touch');
  assert.deepEqual(painted(line(0)), block(4, 1, 8, 3));
  assert.deepEqual(painted(line(2)), block(3, 1, 9, 3));
  const round = line(1);
  assert.deepEqual([at(round, 3, 1), at(round, 3, 2), at(round, 8, 1), at(round, 9, 1)], [255, 255, 255, 0]);
  const dot = (cap) => strokePolygons([{ points: [4, 2], closed: false }], IDENTITY, { width: 2, cap, join: 0, miter: 10, dash: [], phase: 0 });
  assert.deepEqual(dot(0), []);
  assert.deepEqual(painted(fillPolygons(dot(2), false, BOUNDS, 'touch')), block(3, 1, 5, 3));
});

test('dashes are cut along the line, from the phase on, and an odd pattern swaps dashes and gaps the second time', () => {
  const dashed = (dash, phase) => painted(fillPolygons(strokePolygons([{ points: [0, 1, 20, 1], closed: false }], IDENTITY, { width: 2, cap: 0, join: 0, miter: 10, dash, phase }), false, BOUNDS, 'touch'))
    .filter((pixel) => pixel.endsWith(',0')).map((pixel) => Number(pixel.split(',')[0]));
  assert.deepEqual(dashed([4, 4], 0), [0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19]);
  assert.deepEqual(dashed([4, 4], 2), [0, 1, 6, 7, 8, 9, 14, 15, 16, 17]);
  // [3] is 3 on, 3 off.
  assert.deepEqual(dashed([3], 0), [0, 1, 2, 6, 7, 8, 12, 13, 14, 18, 19]);
  // A pattern of no length is a solid line.
  assert.equal(dashed([0, 0], 0).length, 20);
});

test('the line width is a size in user space: a matrix that stretches the page stretches the stroke', () => {
  const stroke = strokePolygons([{ points: [0, 5, 10, 5], closed: false }], [1, 0, 0, 3, 0, 0], { width: 2, cap: 0, join: 0, miter: 10, dash: [], phase: 0 });
  assert.deepEqual(painted(fillPolygons(stroke, false, BOUNDS, 'touch')), block(0, 12, 10, 18));
});

// ---------- Stream filters

const stream = (entries, bytes) => PDFRawStream.of(context.obj(entries), Buffer.from(bytes));
const decoded = (entries, bytes) => [...decodeStream(stream(entries, bytes)).bytes];

/** ASCII85 as the PDF specification describes it, to check the decoder against bytes it did not write. */
function encodeAscii85(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 4) {
    const group = [...bytes.subarray(i, i + 4)];
    const given = group.length;
    while (group.length < 4) group.push(0);
    let value = ((group[0] << 24) | (group[1] << 16) | (group[2] << 8) | group[3]) >>> 0;
    if (value === 0 && given === 4) {
      out += 'z';
      continue;
    }
    const digits = [];
    for (let k = 0; k < 5; k += 1) {
      digits.unshift(String.fromCharCode(33 + (value % 85)));
      value = Math.floor(value / 85);
    }
    out += digits.slice(0, given + 1).join('');
  }
  return `${out}~>`;
}

test('ASCIIHexDecode reads pairs of digits up to >, skips white space, and pads a last digit', () => {
  assert.deepEqual(decoded({ Filter: 'ASCIIHexDecode' }, '48 65\n6C6c 6F>ignored'), [...Buffer.from('Hello')]);
  assert.deepEqual(decoded({ Filter: 'AHx' }, '486>'), [0x48, 0x60]);
});

test('ASCII85Decode reads groups of five, z for four zeros, a short last group, and stops at ~>', () => {
  assert.deepEqual(decoded({ Filter: 'ASCII85Decode' }, '9jqo^~>'), [...Buffer.from('Man ')]);
  assert.deepEqual(decoded({ Filter: 'A85' }, '<~9jqo^~>'), [...Buffer.from('Man ')]);
  assert.deepEqual(decoded({ Filter: 'ASCII85Decode' }, 'z 9j\nqo^ z~>'), [0, 0, 0, 0, ...Buffer.from('Man '), 0, 0, 0, 0]);
  for (let length = 0; length <= 9; length += 1) {
    const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 97 + 13 * length + 200) % 256));
    assert.deepEqual(decoded({ Filter: 'ASCII85Decode' }, encodeAscii85(bytes)), [...bytes], `${length} bytes`);
  }
  assert.deepEqual(decoded({ Filter: 'ASCII85Decode' }, encodeAscii85(Buffer.from([255, 255, 255, 255, 0, 0, 0, 0, 1]))), [255, 255, 255, 255, 0, 0, 0, 0, 1]);
});

test('RunLengthDecode copies a run or repeats a byte, and stops at 128', () => {
  assert.deepEqual(decoded({ Filter: 'RunLengthDecode' }, [2, 65, 66, 67, 254, 68, 0, 69, 128, 70]), [...Buffer.from('ABCDDDE')]);
});

test('LZWDecode reads the example of the PDF specification, and a code for the entry it is about to make', () => {
  // ISO 32000-1, 7.4.4.2: 45 45 45 45 45 65 45 45 45 66 is coded as 256 45 258 258 65 259 66 257, nine bits each.
  const example = [0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01];
  assert.deepEqual(decoded({ Filter: 'LZWDecode' }, example), [45, 45, 45, 45, 45, 65, 45, 45, 45, 66]);
  // 256 7 258 257: the code 258 names the entry that is being made, which is 7 7.
  assert.deepEqual(decoded({ Filter: 'LZW' }, [0x80, 0x01, 0xe0, 0x50, 0x10]), [7, 7, 7]);
});

test('FlateDecode undoes the five PNG predictors, row by row', () => {
  const rows = [
    [0, 10, 20, 30], // None
    [1, 5, 5, 5], // Sub: plus the byte to the left
    [2, 1, 2, 3], // Up: plus the byte above
    [3, 10, 10, 10], // Average of left and above
    [4, 1, 1, 1], // Paeth: the nearest of left, above and above left
  ];
  const parms = { Predictor: 15, Colors: 1, BitsPerComponent: 8, Columns: 3 };
  assert.deepEqual(decoded({ Filter: 'FlateDecode', DecodeParms: parms }, deflateSync(Buffer.from(rows.flat()))), [10, 20, 30, 5, 10, 15, 6, 12, 18, 13, 22, 30, 14, 23, 31]);
  // Two bytes per pixel: "left" is two bytes back.
  const wide = { Predictor: 11, Colors: 2, BitsPerComponent: 8, Columns: 2 };
  assert.deepEqual(decoded({ Filter: 'Fl', DecodeParms: wide }, deflateSync(Buffer.from([1, 1, 2, 3, 4]))), [1, 2, 4, 6]);
  // Predictor 1 is none.
  assert.deepEqual(decoded({ Filter: 'FlateDecode', DecodeParms: { Predictor: 1 } }, deflateSync(Buffer.from([9, 8, 7]))), [9, 8, 7]);
});

test('the TIFF predictor adds each sample to the one before it in its row, and is refused for other than 8 bits', () => {
  const parms = { Predictor: 2, Colors: 2, BitsPerComponent: 8, Columns: 3 };
  assert.deepEqual(decoded({ Filter: 'FlateDecode', DecodeParms: parms }, deflateSync(Buffer.from([1, 2, 1, 1, 1, 1, 250, 0, 10, 0, 0, 0]))), [1, 2, 2, 3, 3, 4, 250, 0, 4, 0, 4, 0]);
  assert.throws(
    () => decoded({ Filter: 'FlateDecode', DecodeParms: { ...parms, BitsPerComponent: 16 } }, deflateSync(Buffer.from([1, 2]))),
    (error) => error instanceof RasterError && error.feature === 'TIFF predictor with 16 bits per component',
  );
});

test('filters are undone in order, each with its own parameters, and a filter that packs an image is left to the caller', () => {
  const hex = deflateSync(Buffer.from('Hello')).toString('hex');
  assert.deepEqual(decoded({ Filter: ['ASCIIHexDecode', 'FlateDecode'] }, `${hex}>`), [...Buffer.from('Hello')]);
  assert.deepEqual(decoded({}, 'as it is'), [...Buffer.from('as it is')]);
  const parms = [null, { Predictor: 12, Columns: 2 }];
  assert.deepEqual(decoded({ Filter: ['AHx', 'Fl'], DecodeParms: parms }, `${deflateSync(Buffer.from([0, 5, 6, 2, 1, 1])).toString('hex')}>`), [5, 6, 6, 7]);
  const { bytes, remaining } = decodeStream(stream({ Filter: ['FlateDecode', 'DCTDecode'] }, deflateSync(Buffer.from('a JPEG'))));
  assert.equal(bytes.toString(), 'a JPEG');
  assert.deepEqual(remaining.map((filter) => filter.name), ['DCTDecode']);
});

// ---------- PDF functions

const near = (actual, expected, tolerance = 1e-9) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= tolerance, `${actual} is not ${expected}`));
};

test('an exponential function goes from C0 to C1 by the power N, within its domain and its range', () => {
  const linear = makeFunction(context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 1], C1: [1, 0.5], N: 1 }));
  near(linear([0]), [0, 1]);
  near(linear([0.5]), [0.5, 0.75]);
  near(linear([1]), [1, 0.5]);
  near(linear([7]), [1, 0.5]);
  near(linear([-7]), [0, 1]);
  const squared = makeFunction(context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 2, Range: [0, 0.2] }));
  near(squared([0.3]), [0.09]);
  near(squared([0.9]), [0.2]);
  // Without C0 and C1 the function goes from 0 to 1.
  near(makeFunction(context.obj({ FunctionType: 2, Domain: [0, 1], N: 1 }))([0.25]), [0.25]);
});

test('a stitching function hands each part of its domain to one function, through Encode', () => {
  const up = context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0], C1: [1], N: 1 });
  const down = context.obj({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0.5], N: 1 });
  const stitched = makeFunction(context.obj({ FunctionType: 3, Domain: [0, 1], Functions: [up, down], Bounds: [0.5], Encode: [0, 1, 0, 1] }));
  near(stitched([0]), [0]);
  near(stitched([0.25]), [0.5]);
  // A bound belongs to the part that starts there.
  near(stitched([0.5]), [1]);
  near(stitched([0.75]), [0.75]);
  near(stitched([1]), [0.5]);
  // Encode may run a part backwards.
  const mirrored = makeFunction(context.obj({ FunctionType: 3, Domain: [0, 1], Functions: [up, up], Bounds: [0.5], Encode: [0, 1, 1, 0] }));
  near(mirrored([0.25]), [0.5]);
  near(mirrored([0.75]), [0.5]);
  near(mirrored([1]), [0]);
});

test('a calculator function runs its program, with its inputs and outputs kept within Domain and Range', () => {
  const program = stream({ FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1] }, '{ dup 1 exch sub exch 2 mul }');
  const run = makeFunction(program);
  near(run([0.25]), [0.75, 0.5]);
  // 0.75 doubled is 1.5, which the range cuts to 1; an input of 3 is 1.
  near(run([0.75]), [0.25, 1]);
  near(run([3]), [0, 1]);
});

test('a sampled function reads its table and goes in a straight line between two samples', () => {
  const table = stream({ FunctionType: 0, Domain: [0, 1], Range: [0, 1, 0, 1], Size: [3], BitsPerSample: 8 }, [0, 255, 255, 0, 0, 51]);
  const sampled = makeFunction(table);
  near(sampled([0]), [0, 1]);
  near(sampled([0.5]), [1, 0]);
  near(sampled([1]), [0, 0.2]);
  near(sampled([0.25]), [0.5, 0.5]);
  near(sampled([0.75]), [0.5, 0.1]);
  // Samples of 4 bits, and of 16: 0, 15 and 0, 65535.
  near(makeFunction(stream({ FunctionType: 0, Domain: [0, 1], Range: [0, 1], Size: [2], BitsPerSample: 4 }, [0x0f]))([0.5]), [0.5]);
  near(makeFunction(stream({ FunctionType: 0, Domain: [0, 1], Range: [0, 1], Size: [2], BitsPerSample: 16 }, [0, 0, 255, 255]))([0.25]), [0.25]);
  // Decode stretches the samples to other values than the range.
  near(makeFunction(stream({ FunctionType: 0, Domain: [0, 1], Range: [0, 1], Decode: [1, 0], Size: [2], BitsPerSample: 8 }, [0, 255]))([0.25]), [0.75]);
});

test('a function the engine does not work out is refused, not guessed', () => {
  const grid = stream({ FunctionType: 0, Domain: [0, 1, 0, 1], Range: [0, 1], Size: [2, 2], BitsPerSample: 8 }, [0, 85, 170, 255]);
  assert.throws(() => makeFunction(grid), (error) => error instanceof RasterError && error.feature === 'sampled function with more than one input');
  assert.throws(() => makeFunction(context.obj({ FunctionType: 9, Domain: [0, 1] })), (error) => error instanceof RasterError && error.feature === 'function of type 9');
});

// ---------- Blend modes

const blend = (mode, backdrop, source) => {
  const out = [0, 0, 0, 0];
  blendCmyk(mode, backdrop, source, out);
  return out;
};

test('the blend modes are the eleven separable and the four non-separable ones of PDF', () => {
  assert.deepEqual([...BLEND_MODES].sort(), ['Color', 'ColorBurn', 'ColorDodge', 'Darken', 'Difference', 'Exclusion', 'HardLight', 'Hue', 'Lighten', 'Luminosity', 'Multiply', 'Overlay', 'Saturation', 'Screen', 'SoftLight']);
});

test('a separable mode works on each ink as the light it lets through, black included', () => {
  const half = [0, 0, 0, 127.5];
  // Multiply: half the light through half the light is a quarter, which is three quarters of the ink.
  near(blend('Multiply', half, half), [0, 0, 0, 191.25]);
  near(blend('Screen', half, half), [0, 0, 0, 63.75]);
  // Multiplying inks never lightens: cyan with magenta is both, and paper changes nothing.
  near(blend('Multiply', [255, 0, 0, 0], [0, 255, 0, 0]), [255, 255, 0, 0]);
  near(blend('Multiply', [51, 102, 153, 204], [0, 0, 0, 0]), [51, 102, 153, 204]);
  near(blend('Screen', [255, 0, 0, 0], [0, 255, 0, 0]), [0, 0, 0, 0]);
  near(blend('Darken', [255, 0, 51, 0], [0, 255, 102, 0]), [255, 255, 102, 0]);
  near(blend('Lighten', [255, 0, 51, 0], [0, 255, 102, 0]), [0, 0, 51, 0]);
  // Difference with paper inverts, and with itself gives full ink (no light).
  near(blend('Difference', [51, 0, 255, 0], [0, 0, 0, 0]), [204, 255, 0, 255]);
  near(blend('Difference', [51, 51, 51, 51], [51, 51, 51, 51]), [255, 255, 255, 255]);
  near(blend('Exclusion', [0, 0, 0, 0], [51, 0, 255, 102]), [204, 255, 0, 153]);
  // Hard light with a light source screens, with a dark source multiplies; overlay is hard light with the two swapped.
  near(blend('HardLight', half, [0, 0, 0, 0]), [0, 0, 0, 0]);
  near(blend('HardLight', half, [0, 0, 0, 255]), [0, 0, 0, 255]);
  near(blend('Overlay', [0, 0, 0, 51], [0, 0, 0, 204]), blend('HardLight', [0, 0, 0, 204], [0, 0, 0, 51]));
  near(blend('ColorDodge', [0, 0, 0, 255], [0, 0, 0, 0]), [0, 0, 0, 255]);
  near(blend('ColorDodge', half, half), [0, 0, 0, 0]);
  near(blend('ColorBurn', [0, 0, 0, 0], half), [0, 0, 0, 0]);
  near(blend('ColorBurn', half, half), [0, 0, 0, 255]);
  // Soft light with a source of half light changes nothing.
  near(blend('SoftLight', [51, 102, 153, 204], [127.5, 127.5, 127.5, 127.5]), [51, 102, 153, 204], 1e-6);
});

test('a non-separable mode works on cyan, magenta and yellow together, and takes the black from one side', () => {
  // Luminosity: the colour of the backdrop, as light as the source; the black is the source's.
  near(blend('Luminosity', [255, 0, 0, 0], [0, 0, 0, 77]), [0, 0, 0, 77]);
  // Color: the colour of the source, as light as the backdrop; the black is the backdrop's.
  near(blend('Color', [0, 0, 0, 100], [255, 0, 0, 50]), [0, 0, 0, 100]);
  // Hue of a colour on grey is grey: grey has no saturation to give.
  near(blend('Hue', [127.5, 127.5, 127.5, 30], [255, 0, 0, 0]), [127.5, 127.5, 127.5, 30], 1e-6);
  // Saturation of grey on a colour takes the colour away and keeps how light it is: cyan lets 70% of the light through.
  near(blend('Saturation', [255, 0, 0, 0], [127.5, 127.5, 127.5, 0]), [76.5, 76.5, 76.5, 0], 1e-6);
});

// ---------- The lexer

test('a content stream is read into operators with their operands', () => {
  const content = Buffer.from('q 1 0 0 -1 10.5 +.25 cm % a comment\n/Na#6De (a\\(b\\)\\n\\101\\\nz(c)) Tj <48 656> [1 (x) /Y true null] TJ <</A 1 /B [2 <</C /D>>]>> BDC f* Q', 'latin1');
  assert.deepEqual([...parseContent(content)], [
    { op: 'q', args: [] },
    { op: 'cm', args: [1, 0, 0, -1, 10.5, 0.25] },
    { op: 'Tj', args: [{ name: 'Name' }, Buffer.from('a(b)\nAz(c)')] },
    { op: 'TJ', args: [Buffer.from([0x48, 0x65, 0x60]), [1, Buffer.from('x'), { name: 'Y' }, true, null]] },
    { op: 'BDC', args: [{ dict: { A: 1, B: [2, { dict: { C: { name: 'D' } } }] } }] },
    { op: 'f*', args: [] },
    { op: 'Q', args: [] },
  ]);
});

test('an inline image is one operator with its dictionary and its bytes, which may hold the letters EI', () => {
  const content = Buffer.concat([Buffer.from('BI /W 2 /H 1 /BPC 8 /CS /G ID '), Buffer.from([0x45, 0x49, 0x41, 0xff]), Buffer.from(' EI 5 w')]);
  const operations = [...parseContent(content)];
  assert.deepEqual(operations.map((operation) => operation.op), ['BI', 'w']);
  assert.deepEqual(operations[0].dict, { W: 2, H: 1, BPC: 8, CS: { name: 'G' } });
  assert.deepEqual([...operations[0].data], [0x45, 0x49, 0x41, 0xff]);
  assert.deepEqual(operations[1].args, [5]);
});

// ---------- JPEG

/** A soft picture, w by h, of the channels asked for: every channel a slow ramp, so that a JPEG keeps it nearly as it is. */
function ramp(width, height, channels) {
  const data = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) for (let c = 0; c < channels; c += 1) data[(y * width + x) * channels + c] = 40 + ((x * (c + 2) + y * (4 - c)) * 3) % 170;
  return data;
}

/** The largest difference between two runs of bytes. */
const farthest = (a, b) => a.reduce((most, value, i) => Math.max(most, Math.abs(value - b[i])), 0);

test('a baseline JPEG is decoded to the samples another decoder gives, in grey and in colour', async () => {
  const grey = await sharp(ramp(24, 17, 1), { raw: { width: 24, height: 17, channels: 1 } }).toColourspace('b-w').jpeg({ quality: 95 }).toBuffer();
  const greyOurs = decodeJpeg(grey);
  assert.deepEqual([greyOurs.width, greyOurs.height, greyOurs.components], [24, 17, 1]);
  assert.ok(farthest(greyOurs.data, await sharp(grey).toColourspace('b-w').raw().toBuffer()) <= 1);

  const colour = await sharp(ramp(24, 17, 3), { raw: { width: 24, height: 17, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  const colourOurs = decodeJpeg(colour);
  assert.deepEqual([colourOurs.width, colourOurs.height, colourOurs.components], [24, 17, 3]);
  assert.ok(farthest(colourOurs.data, await sharp(colour).raw().toBuffer()) <= 2);
});

test('a JPEG whose colour has fewer samples than its brightness is decoded too, and a progressive one is refused', async () => {
  // Flat colour, so that how the missing samples are filled in makes no difference.
  const flat = Buffer.alloc(32 * 32 * 3);
  for (let i = 0; i < flat.length; i += 3) flat.set([200, 120, 40], i);
  const subsampled = await sharp(flat, { raw: { width: 32, height: 32, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: '4:2:0' }).toBuffer();
  assert.ok(farthest(decodeJpeg(subsampled).data, flat) <= 3);
  const progressive = await sharp(flat, { raw: { width: 32, height: 32, channels: 3 } }).jpeg({ progressive: true }).toBuffer();
  assert.throws(() => decodeJpeg(progressive), (error) => error instanceof RasterError && error.feature === 'progressive JPEG');
});

// ---------- The TIFF writer

test('the TIFF writer gives a file that another reader opens: the same pixels, the profile, the resolution', async () => {
  const width = 5;
  const height = 3;
  const data = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 37) % 256);
  const tiff = writeTiff({ width, height, data, dpi: 600, profile: profile.bytes, software: 'A test' });
  const meta = await sharp(tiff).metadata();
  assert.deepEqual([meta.format, meta.space, meta.channels, meta.width, meta.height, meta.density], ['tiff', 'cmyk', 4, 5, 3, 600]);
  assert.ok(Buffer.from(meta.icc).equals(profile.bytes));
  assert.ok((await cmykPixels(tiff)).data.equals(Buffer.from(data)));
  const tags = tiffTags(tiff);
  assert.deepEqual([tags.get(258), tags.get(259), tags.get(262), tags.get(277), tags.get(278), tags.get(332)], [[8, 8, 8, 8], [8], [5], [4], [3], [1]]);
  assert.equal(tags.get(305), 'A test');
  // Tags are in rising order, as the specification asks.
  assert.deepEqual([...tags.keys()], [...tags.keys()].sort((a, b) => a - b));
});

test('a TIFF given in strips holds the same pixels as one given whole', async () => {
  const width = 4;
  const height = 5;
  const data = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 91 + 7) % 256);
  // Strips of 2 rows: 2, 2 and 1.
  const strips = [0, 2, 4].map((row) => deflateSync(data.subarray(row * width * 4, Math.min(height, row + 2) * width * 4)));
  const tiff = writeTiff({ width, height, strips, rowsPerStrip: 2, dpi: 300, profile: profile.bytes, software: 'A test, with an odd length' });
  assert.ok((await cmykPixels(tiff)).data.equals(Buffer.from(data)));
  const tags = tiffTags(tiff);
  assert.deepEqual([tags.get(278), tags.get(273).length, tags.get(279)], [[2], 3, strips.map((strip) => strip.length)]);
});
