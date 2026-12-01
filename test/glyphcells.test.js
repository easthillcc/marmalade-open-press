// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Type 3 mask glyphs as Ghostscript draws them. The expected numbers were measured on Ghostscript's own pixels.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GlyphCells, glyphGrid, snapGlyphOrigin } from '../src/raster/glyph.js';

const box = { x0: 0, y0: 0, x1: 20, y1: 20 };
const rectangle = (x0, y0, x1, y1) => ({ points: [x0, y0, x1, y0, x1, y1, x0, y1], closed: true });

test('the grid follows the size of the font box: 4 x 4 under 60 pixels, 2 from 60, one cell from 200, and not cached when too big', () => {
  assert.deepEqual(glyphGrid(40, 40, true), { across: 4, down: 4, cached: true });
  assert.deepEqual(glyphGrid(59.9, 59.9, true), { across: 4, down: 4, cached: true });
  assert.deepEqual(glyphGrid(60, 40, true), { across: 2, down: 4, cached: true });
  assert.deepEqual(glyphGrid(40, 60, true), { across: 4, down: 2, cached: true });
  assert.deepEqual(glyphGrid(80, 69, true), { across: 2, down: 2, cached: true });
  assert.deepEqual(glyphGrid(230, 230, true), { across: 1, down: 1, cached: true });
  assert.deepEqual(glyphGrid(500, 100, true), { across: 4, down: 4, cached: false });
  assert.deepEqual(glyphGrid(40, 40, false), { across: 4, down: 4, cached: false });
});

const nearly = (actual, expected) => assert.ok(actual.every((v, i) => Math.abs(v - expected[i]) < 1e-9), `${actual} is not ${expected}`);

test('the origin moves to the nearest quarter pixel across (half up) and the nearest whole pixel down', () => {
  const grid = glyphGrid(40, 40, true);
  nearly(snapGlyphOrigin([1, 0, 0, 1, 10.125, 20.5], grid).slice(4), [10.25, 21]);
  nearly(snapGlyphOrigin([1, 0, 0, 1, 10.1, 20.49], grid).slice(4), [10, 20]);
  nearly(snapGlyphOrigin([1, 0, 0, 1, 10.3, 20.2], glyphGrid(80, 80, true)).slice(4), [10.5, 20]);
  nearly(snapGlyphOrigin([1, 0, 0, 1, 10.3, 20.2], glyphGrid(500, 100, true)).slice(4), [10, 20]);
});

test('a bar of a quarter pixel paints one cell: 4 of 255 levels of 16, and a bar of a half pixel paints two', () => {
  const mask = (grid, x0, x1) => { const c = new GlyphCells(grid); c.add([rectangle(x0, 2, x1, 4)], false, box); return c.toMask(); };
  assert.equal(mask(glyphGrid(40, 40, true), 3, 3.25).data[0], 68);
  assert.equal(mask(glyphGrid(40, 40, true), 3, 3.5).data[0], 137);
  assert.equal(mask(glyphGrid(40, 40, true), 3, 3.75).data[0], 188);
  assert.equal(mask(glyphGrid(40, 40, true), 3, 4).data[0], 255);
});

test('a shape that enters a cell by a hair paints that cell; with 2 x 2 cells a pixel has four levels', () => {
  const mask = (grid, x0, x1) => { const c = new GlyphCells(grid); c.add([rectangle(x0, 2, x1, 4)], false, box); return c.toMask(); };
  // 3.51 pixels reaches into the third cell of the pixel.
  assert.equal(mask(glyphGrid(40, 40, true), 3, 3.26).data[0], 137);
  assert.equal(mask(glyphGrid(100, 100, true), 3, 3.1).data[0], 171);
  assert.equal(mask(glyphGrid(100, 100, true), 3, 3.6).data[0], 255);
  assert.equal(mask(glyphGrid(230, 230, true), 3, 3.01).data[0], 255);
});

test('two fills of one glyph are one mask: where they overlap the pixel is not painted twice', () => {
  const cells = new GlyphCells(glyphGrid(40, 40, true));
  cells.add([rectangle(3, 2, 3.5, 4)], false, box);
  cells.add([rectangle(3.25, 2, 3.75, 4)], false, box);
  assert.equal(cells.toMask().data[0], 188);
});
