// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The glyphs of a Type 3 font that give no colour of their own (d1), drawn as Ghostscript draws them: as a small
// mask kept apart from the page. The rules below were measured on Ghostscript's pixels, not read from its source.
//
// A glyph is drawn once into a grid of cells finer than the pixels, and a pixel then shows how many of its cells
// were painted. The cell is painted when the shape touches it at all. The grid depends on the size of the font's
// bounding box on the page:
//   - A box under 60 pixels across has 4 cells across a pixel; from 60 pixels, 2. The same for the height.
//   - With 4 x 4 cells a pixel shows 16 levels; with fewer cells, 4 levels.
//   - A box of 200 pixels or more both ways, and not too big, has one cell: the pixel is full when touched.
//   - A box too big for the cache (about 38000 pixels square, or a glyph that leaves its box) is drawn with 4 x 4
//     cells, and nothing more is known about its origin than the whole pixel.
// The origin of the glyph moves to the nearest whole pixel down, and to the nearest cell across (half up).

import { apply, fillTouching } from './geom.js';

/** A box this many pixels across (or high) or more has 2 cells per pixel along that side, and less has 4. */
const FINE_BOX = 60;

/** A box this many pixels both ways or more has one cell per pixel, when it is not too big. */
const WHOLE_PIXEL_BOX = 200;

/** A box of this many square pixels or more cannot be cached with 2 cells, and one of this many with 1 cell. */
const CACHE_AREA = 38000;
const WHOLE_PIXEL_AREA = 66000;

/** How far a glyph may leave the font's box, in glyph units, and still be inside it. */
const BOX_TOLERANCE = 1e-3;

/**
 * @typedef {object} GlyphGrid
 * @property {number} across  Cells across one pixel.
 * @property {number} down  Cells down one pixel.
 * @property {boolean} cached  False when the origin moves to a whole pixel across too.
 */

/**
 * The grid Ghostscript draws a glyph in.
 * @param {number} width  Of the bounding box of the font on the page, in pixels. 0 when it is not known.
 * @param {number} height
 * @param {boolean} insideBox  False when the glyph leaves the box of its font.
 * @returns {GlyphGrid}
 */
export function glyphGrid(width, height, insideBox) {
  if (!(width > 0 && height > 0)) return { across: 4, down: 4, cached: true };
  const area = width * height;
  if (insideBox && width >= WHOLE_PIXEL_BOX && height >= WHOLE_PIXEL_BOX && area < WHOLE_PIXEL_AREA) return { across: 1, down: 1, cached: true };
  if (!insideBox || area >= CACHE_AREA) return { across: 4, down: 4, cached: false };
  return { across: width < FINE_BOX ? 4 : 2, down: height < FINE_BOX ? 4 : 2, cached: true };
}

/**
 * @param {number[]} fontBox  [x0, y0, x1, y1] of the font in glyph units; the corners may come in any order.
 * @param {number[]} matrix  Glyph space to device pixels.
 * @returns {{width: number, height: number}} The size of the box on the page, in pixels.
 */
export function boxSize(fontBox, matrix) {
  const corners = [[fontBox[0], fontBox[1]], [fontBox[2], fontBox[1]], [fontBox[2], fontBox[3]], [fontBox[0], fontBox[3]]].map(([x, y]) => apply(matrix, x, y));
  const xs = corners.map((corner) => corner[0]);
  const ys = corners.map((corner) => corner[1]);
  return { width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/**
 * @param {number[]} glyphBox  [x0, y0, x1, y1] the glyph says it fills (d1).
 * @param {number[]} fontBox  The box of the font.
 * @returns {boolean} True when the glyph box lies in the font box.
 */
export function insideFontBox(glyphBox, fontBox) {
  const left = Math.min(fontBox[0], fontBox[2]);
  const right = Math.max(fontBox[0], fontBox[2]);
  const bottom = Math.min(fontBox[1], fontBox[3]);
  const top = Math.max(fontBox[1], fontBox[3]);
  return Math.min(glyphBox[0], glyphBox[2]) >= left - BOX_TOLERANCE && Math.max(glyphBox[0], glyphBox[2]) <= right + BOX_TOLERANCE
    && Math.min(glyphBox[1], glyphBox[3]) >= bottom - BOX_TOLERANCE && Math.max(glyphBox[1], glyphBox[3]) <= top + BOX_TOLERANCE;
}

/**
 * Moves the glyph origin where Ghostscript puts it.
 * @param {number[]} matrix  Glyph space to device pixels.
 * @param {GlyphGrid} grid
 * @returns {number[]} The same matrix, moved.
 */
export function snapGlyphOrigin(matrix, grid) {
  const across = grid.cached ? grid.across : 1;
  const [x, y] = apply(matrix, 0, 0);
  const snappedX = Math.floor(x * across + 0.5) / across;
  const snappedY = Math.floor(y + 0.5);
  return [matrix[0], matrix[1], matrix[2], matrix[3], matrix[4] + snappedX - x, matrix[5] + snappedY - y];
}

/**
 * What a pixel shows for 'painted' of its 'cells' cells painted.
 * @param {number} painted
 * @param {number} cells
 * @returns {number} Coverage, 0 to 255.
 */
function levelOf(painted, cells) {
  // The count becomes a level from 0 to 15: with 16 cells every count has its own level, with fewer cells only 0, 5, 10 and 15 are used.
  const level = cells === 16 ? Math.floor((15 * painted) / cells + 0.5) : 5 * Math.floor((3 * painted) / cells + 0.5);
  // A level is 17 levels of 255 each, and from the eighth on Ghostscript rounds up by one.
  return Math.min(255, level * 17 + (level >= 8 ? 1 : 0));
}

/** The cells of one glyph: what its fills and strokes paint, together. */
export class GlyphCells {
  /** @param {GlyphGrid} grid */
  constructor(grid) {
    this.grid = grid;
    /** One mask of cells for each fill, in cell coordinates. @type {import('./geom.js').Mask[]} */
    this.parts = [];
  }

  /**
   * Adds the cells a shape touches.
   * @param {import('./geom.js').Polygon[]} polygons  In device pixels.
   * @param {boolean} evenOdd
   * @param {{x0: number, y0: number, x1: number, y1: number}} bounds  In device pixels.
   */
  add(polygons, evenOdd, bounds) {
    const { across, down } = this.grid;
    const scaled = polygons.map((polygon) => ({ points: polygon.points.map((value, i) => value * (i % 2 === 0 ? across : down)), closed: polygon.closed }));
    const part = fillTouching(scaled, evenOdd, { x0: bounds.x0 * across, y0: bounds.y0 * down, x1: bounds.x1 * across, y1: bounds.y1 * down });
    if (part) this.parts.push(part);
  }

  /** @returns {import('./geom.js').Mask | null} The glyph as pixels, or null when nothing was painted. */
  toMask() {
    if (!this.parts.length) return null;
    const { across, down } = this.grid;
    const cells = across * down;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const part of this.parts) {
      left = Math.min(left, part.x0);
      top = Math.min(top, part.y0);
      right = Math.max(right, part.x0 + part.width);
      bottom = Math.max(bottom, part.y0 + part.height);
    }
    // Whole pixels, so that every pixel holds all its cells.
    left = Math.floor(left / across) * across;
    top = Math.floor(top / down) * down;
    const width = Math.ceil((right - left) / across) * across;
    const height = Math.ceil((bottom - top) / down) * down;
    const painted = new Uint8Array(width * height);
    for (const part of this.parts) {
      for (let y = 0; y < part.height; y += 1) {
        const row = (part.y0 + y - top) * width + part.x0 - left;
        for (let x = 0; x < part.width; x += 1) if (part.data[y * part.width + x]) painted[row + x] = 1;
      }
    }
    const pixelsAcross = width / across;
    const pixelsDown = height / down;
    const data = new Uint8Array(pixelsAcross * pixelsDown);
    for (let pixelY = 0; pixelY < pixelsDown; pixelY += 1) {
      for (let pixelX = 0; pixelX < pixelsAcross; pixelX += 1) {
        let count = 0;
        for (let y = 0; y < down; y += 1) {
          const row = (pixelY * down + y) * width + pixelX * across;
          for (let x = 0; x < across; x += 1) count += painted[row + x];
        }
        data[pixelY * pixelsAcross + pixelX] = count ? levelOf(count, cells) : 0;
      }
    }
    return { x0: left / across, y0: top / down, width: pixelsAcross, height: pixelsDown, data };
  }
}
