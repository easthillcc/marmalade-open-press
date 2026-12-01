// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Geometry for the rasteriser: matrices, curves made into straight pieces, the scanline fill and the outline of a
// stroke. Written from the PDF specification (ISO 32000-1, 8.3 to 8.5).

/**
 * The six numbers [a b c d e f] of a PDF matrix.
 * @typedef {number[]} Matrix
 */

/**
 * One piece of a path, in the words of the content stream: ['m', x, y], ['l', x, y],
 * ['c', x1, y1, x2, y2, x3, y3] or ['h'].
 * @typedef {(string | number)[]} PathSegment
 */

/**
 * A run of straight lines. points holds x0, y0, x1, y1 and so on. inside, when there is one, says for each point whether it
 * lies inside a curve (flatten with exact): a stroke joins the pieces there with a bevel, whatever the line join is.
 * @typedef {{points: number[], closed: boolean, inside?: boolean[]}} Polygon
 */

/**
 * A rectangle of pixels with one byte of coverage each, 0 to 255. data is null when every pixel is fully covered.
 * @typedef {{x0: number, y0: number, width: number, height: number, data: Uint8Array | null}} Mask
 */

/** How many sample lines cross one row of pixels, and how many sample points a line has inside one pixel. */
const SAMPLES = 16;

/** A coordinate this close to a whole pixel is that pixel: a conversion from points leaves 499.99999 for 500. */
const SNAP = 1e-4;

/**
 * @param {Matrix} first
 * @param {Matrix} second
 * @returns {Matrix} The matrix that applies first, then second.
 */
export function multiply(first, second) {
  return [
    first[0] * second[0] + first[1] * second[2],
    first[0] * second[1] + first[1] * second[3],
    first[2] * second[0] + first[3] * second[2],
    first[2] * second[1] + first[3] * second[3],
    first[4] * second[0] + first[5] * second[2] + second[4],
    first[4] * second[1] + first[5] * second[3] + second[5],
  ];
}

/**
 * @param {Matrix} matrix
 * @returns {Matrix | null} The inverse, or null for a matrix that flattens everything onto a line.
 */
export function invert(matrix) {
  const determinant = matrix[0] * matrix[3] - matrix[1] * matrix[2];
  if (Math.abs(determinant) < 1e-14) return null;
  return [
    matrix[3] / determinant,
    -matrix[1] / determinant,
    -matrix[2] / determinant,
    matrix[0] / determinant,
    (matrix[2] * matrix[5] - matrix[3] * matrix[4]) / determinant,
    (matrix[1] * matrix[4] - matrix[0] * matrix[5]) / determinant,
  ];
}

/**
 * @param {Matrix} matrix
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]} The point, moved by the matrix.
 */
export const apply = (matrix, x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];

/**
 * The flatness Ghostscript starts with: a curve is cut into equal steps of the parameter until no step leaves the
 * curve by more than this many device pixels, counting the distance along x and along y together.
 */
const FLATNESS = 1;

/** How much a line width adds to the second differences that a stroke counts: 0.8954 is 2 x (1 - k) of the circle's Bezier arc, so that a circle of radius r stroked w wide is counted as one of radius r + w. */
const STROKE_SECOND = 0.8954;

/** The most pieces one curve gets, however long it is. */
const MOST_PIECES = 1024;

/**
 * How far along the first and the last control leg the curve's polygon turns: 3/4 of a step, and never more than a quarter of the leg.
 */
const END_LEG = 0.75;
const MOST_END_LEG = 0.25;

/**
 * How many equal steps of the parameter Ghostscript cuts a curve into for a fill or a clip, read from its pixels: the
 * least 2^k for which the largest second difference of the control points, along x plus along y, times 3/4, over the
 * square of the steps, is at most the flatness. A stroke counts as if the curve were wider by the line width (on a
 * circle: the radius plus the width), so that a wide stroke has more steps.
 * @param {number} x0  The start, then the two control points and the end, in device pixels.
 * @param {number} width  The line width on the device: 0 for a fill and a clip.
 * @returns {number} 1, 2, 4 and so on.
 */
function exactPieces(x0, y0, x1, y1, x2, y2, x3, y3, width) {
  const ax = x0 - 2 * x1 + x2;
  const ay = y0 - 2 * y1 + y2;
  const bx = x1 - 2 * x2 + x3;
  const by = y1 - 2 * y2 + y3;
  const second = Math.max(Math.abs(ax), Math.abs(bx)) + Math.max(Math.abs(ay), Math.abs(by)) + STROKE_SECOND * width;
  let pieces = 1;
  while (pieces < MOST_PIECES && 0.75 * second > FLATNESS * pieces * pieces) pieces *= 2;
  return pieces;
}

/**
 * The points that make one curve straight pieces. The polygon does not start along the chord to the first point of
 * the curve: it leaves the start along the first control leg and arrives along the last one, 3/4 of a step in and as far
 * as 1/4 of the leg, as Ghostscript's does.
 * @param {Polygon} polygon  The polygon so far; this curve's points are added, and all but the last are marked as inside the curve.
 * @param {number} pieces  From exactPieces.
 * @param {number} x0  The start, then the two control points and the end.
 */
function addExactCurve(polygon, pieces, x0, y0, x1, y1, x2, y2, x3, y3) {
  const out = polygon.points;
  const before = out.length / 2;
  const leg = Math.min(MOST_END_LEG, END_LEG / pieces);
  out.push(x0 + leg * (x1 - x0), y0 + leg * (y1 - y0));
  for (let i = 1; i < pieces; i += 1) {
    const t = i / pieces;
    const u = 1 - t;
    out.push(
      u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
      u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
    );
  }
  out.push(x3 - leg * (x3 - x2), y3 - leg * (y3 - y2), x3, y3);
  const inside = (polygon.inside ??= []);
  while (inside.length < before) inside.push(false);
  for (let i = before; i < out.length / 2 - 1; i += 1) inside.push(true);
  inside.push(false);
}

/**
 * Takes a path through a matrix and makes its curves into straight pieces.
 * @param {PathSegment[]} path
 * @param {Matrix} matrix
 * @param {boolean | {measure: Matrix, width: number}} [exact]  Cut the curves as Ghostscript cuts those of a fill or a clip (exactPieces,
 *   addExactCurve). For a stroke, whose path is taken in user space: measure is the matrix to the device, in which the steps are counted,
 *   and width the line width on the device. Otherwise a curve gets more pieces the longer it is on the device, from 2 to 64:
 *   that is for glyphs, which are not drawn by this rule.
 * @returns {Polygon[]}
 */
export function flatten(path, matrix, exact = false) {
  const measure = exact && exact !== true ? exact.measure : matrix;
  const width = exact && exact !== true ? exact.width : 0;
  const polygons = [];
  let current = null;
  let currentX = 0;
  let currentY = 0;
  let startX = 0;
  let startY = 0;
  // The same points as the path has them, for counting the steps of a curve on the device.
  let penX = 0;
  let penY = 0;
  let penStartX = 0;
  let penStartY = 0;
  for (const segment of path) {
    if (segment[0] === 'm') {
      if (current && current.points.length >= 2) polygons.push(current);
      [currentX, currentY] = apply(matrix, segment[1], segment[2]);
      startX = currentX;
      startY = currentY;
      penX = segment[1];
      penY = segment[2];
      penStartX = penX;
      penStartY = penY;
      current = { points: [currentX, currentY], closed: false };
    } else if (segment[0] === 'l') {
      [currentX, currentY] = apply(matrix, segment[1], segment[2]);
      penX = segment[1];
      penY = segment[2];
      current.points.push(currentX, currentY);
    } else if (segment[0] === 'c') {
      const [x1, y1] = apply(matrix, segment[1], segment[2]);
      const [x2, y2] = apply(matrix, segment[3], segment[4]);
      const [x3, y3] = apply(matrix, segment[5], segment[6]);
      if (exact) {
        let pieces;
        if (measure === matrix) {
          pieces = exactPieces(currentX, currentY, x1, y1, x2, y2, x3, y3, width);
        } else {
          const [m0x, m0y] = apply(measure, penX, penY);
          const [m1x, m1y] = apply(measure, segment[1], segment[2]);
          const [m2x, m2y] = apply(measure, segment[3], segment[4]);
          const [m3x, m3y] = apply(measure, segment[5], segment[6]);
          pieces = exactPieces(m0x, m0y, m1x, m1y, m2x, m2y, m3x, m3y, width);
        }
        addExactCurve(current, pieces, currentX, currentY, x1, y1, x2, y2, x3, y3);
      } else {
        const length = Math.hypot(x1 - currentX, y1 - currentY) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
        const pieces = Math.max(2, Math.min(64, Math.ceil(Math.sqrt(length) * 1.2)));
        for (let i = 1; i <= pieces; i += 1) {
          const t = i / pieces;
          const u = 1 - t;
          current.points.push(
            u * u * u * currentX + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
            u * u * u * currentY + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
          );
        }
      }
      currentX = x3;
      currentY = y3;
      penX = segment[5];
      penY = segment[6];
    } else if (segment[0] === 'h') {
      if (current) {
        current.closed = true;
        currentX = startX;
        currentY = startY;
        penX = penStartX;
        penY = penStartY;
      }
    }
  }
  if (current && current.points.length >= 2) polygons.push(current);
  return polygons;
}

/**
 * @param {Polygon[]} polygons
 * @returns {{x0: number, y0: number, x1: number, y1: number}} The box around every point. x1 is below x0 when there is no point.
 */
function boxOf(polygons) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const polygon of polygons) {
    for (let i = 0; i < polygon.points.length; i += 2) {
      const x = polygon.points[i];
      const y = polygon.points[i + 1];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { x0, y0, x1, y1 };
}

/**
 * The edges of the polygons as typed arrays, each going down the page, with the order in which a scanline meets them.
 * Every polygon is closed for a fill, whether its path was closed or not. A level edge crosses no scanline and is left out.
 * @param {Polygon[]} polygons
 * @returns {{count: number, topX: Float64Array, topY: Float64Array, bottomY: Float64Array, direction: Int8Array, slope: Float64Array, order: Int32Array}}
 *   direction is +1 for an edge drawn downwards and -1 for one drawn upwards; slope is the change of x per row.
 */
function buildEdges(polygons) {
  let capacity = 0;
  for (const polygon of polygons) capacity += polygon.points.length / 2;
  const topX = new Float64Array(capacity);
  const topY = new Float64Array(capacity);
  const bottomX = new Float64Array(capacity);
  const bottomY = new Float64Array(capacity);
  const direction = new Int8Array(capacity);
  const slope = new Float64Array(capacity);
  let count = 0;
  for (const polygon of polygons) {
    const { points } = polygon;
    const corners = points.length / 2;
    if (corners < 2) continue;
    for (let i = 0; i < corners; i += 1) {
      const next = (i + 1) % corners;
      // Two points make one edge, not one there and one back.
      if (next === 0 && corners < 3) continue;
      const fromX = points[2 * i];
      const fromY = points[2 * i + 1];
      const toX = points[2 * next];
      const toY = points[2 * next + 1];
      if (fromY === toY) continue;
      if (fromY < toY) {
        topX[count] = fromX;
        topY[count] = fromY;
        bottomX[count] = toX;
        bottomY[count] = toY;
        direction[count] = 1;
      } else {
        topX[count] = toX;
        topY[count] = toY;
        bottomX[count] = fromX;
        bottomY[count] = fromY;
        direction[count] = -1;
      }
      slope[count] = (bottomX[count] - topX[count]) / (bottomY[count] - topY[count]);
      count += 1;
    }
  }
  const order = new Int32Array(count);
  for (let i = 0; i < count; i += 1) order[i] = i;
  order.sort((a, b) => topY[a] - topY[b]);
  return { count, topX, topY, bottomY, direction, slope, order };
}

/**
 * The pixels that hold a sample point inside the span from start to end. The sample points of a pixel are at
 * (k + 0.5) / 16 of its width. An edge 0.0025 of a pixel into a pixel paints nothing there, and an edge 0.2 of a
 * pixel in paints it, as Ghostscript does.
 * A span too thin to hold any sample point still paints the pixel it lies in, except when it lies across the
 * line between two pixels: then it paints nothing.
 * @param {number} start
 * @param {number} end
 * @returns {[number, number]} The first pixel painted, and the one after the last.
 */
export function touchSpan(start, end) {
  const first = Math.floor(Math.ceil(start * SAMPLES - 0.5 - 1e-6) / SAMPLES);
  const after = Math.floor((Math.ceil(end * SAMPLES - 0.5 - 1e-6) - 1) / SAMPLES) + 1;
  return [first, after];
}

/**
 * Moves every coordinate that is a whole pixel but for rounding onto that pixel, in place. Without it a
 * rectangle that ends at 499.99999 would paint, or miss, a whole row.
 * @param {Polygon[]} polygons
 * @returns {Polygon[]} The same polygons.
 */
export function snapToPixels(polygons) {
  for (const polygon of polygons) {
    const { points } = polygon;
    for (let i = 0; i < points.length; i += 1) {
      const whole = Math.round(points[i]);
      if (Math.abs(points[i] - whole) < SNAP) points[i] = whole;
    }
  }
  return polygons;
}

/** Ghostscript keeps a coordinate in steps of 1/256 of a pixel: an edge 0.5/256 past a pixel line is on the line. */
const FIXED = 256;

/** Float noise, in pixels, that is not an overlap: a slanted edge computed to 1e-13 off a pixel line. */
const OVERLAP_NOISE = 1e-7;

/**
 * Moves every coordinate to the nearest 1/256 of a pixel, halves upwards, in place. This is the grid Ghostscript
 * draws on, and it also puts 499.99999 on 500.
 * @param {Polygon[]} polygons
 * @returns {Polygon[]} The same polygons.
 */
export function snapToFixed(polygons) {
  for (const { points } of polygons) {
    for (let i = 0; i < points.length; i += 1) points[i] = Math.floor(points[i] * FIXED + 0.5) / FIXED;
  }
  return polygons;
}

/**
 * The pixels a span overlaps, as Ghostscript fills a rectangle: every pixel that holds any part of it. A span with no
 * width still paints the pixel it starts in. The ends are taken to 1/256 first, as snapToFixed does.
 * @param {number} start
 * @param {number} end
 * @returns {[number, number]} The first pixel painted, and the one after the last.
 */
export function coverSpan(start, end) {
  const first = Math.floor(Math.floor(start * FIXED + 0.5) / FIXED + OVERLAP_NOISE);
  return [first, Math.max(first + 1, Math.ceil(Math.floor(end * FIXED + 0.5) / FIXED - OVERLAP_NOISE))];
}

/**
 * Fills polygons so that every pixel that any part of the shape overlaps is painted: no smoothing, and no thin
 * shape lost. Ghostscript does this for fills and clips; a triangle's pixels differ from this rule in 2 of 16 000.
 * Each row of pixels is cut into strips at every height where an edge starts or ends; in a strip the shape is a few
 * trapezoids, and a trapezoid overlaps the pixels from its leftmost point to its rightmost.
 * @param {Polygon[]} polygons  In device pixels. Their points are moved to 1/256 of a pixel.
 * @param {boolean} evenOdd  The even-odd rule; otherwise the nonzero winding rule.
 * @param {{x0: number, y0: number, x1: number, y1: number}} bounds  Nothing is painted outside.
 * @returns {Mask | null} null when nothing can be painted.
 */
export function coverPolygons(polygons, evenOdd, bounds) {
  snapToFixed(polygons);
  const box = boxOf(polygons);
  if (!(box.x1 >= box.x0)) return null;
  const left = Math.max(bounds.x0, Math.floor(box.x0));
  const top = Math.max(bounds.y0, Math.floor(box.y0));
  const right = Math.min(bounds.x1, Math.ceil(box.x1));
  const bottom = Math.min(bounds.y1, Math.ceil(box.y1));
  if (right <= left || bottom <= top) return null;
  const width = right - left;
  const data = new Uint8Array(width * (bottom - top));
  const edges = buildEdges(polygons);
  const active = new Int32Array(edges.count);
  const order = new Int32Array(edges.count);
  const crossings = new Float64Array(edges.count);
  const heights = new Float64Array(2 * edges.count + 2);
  let activeCount = 0;
  let nextEdge = 0;
  const xAt = (edge, y) => edges.topX[edge] + (y - edges.topY[edge]) * edges.slope[edge];
  for (let rowY = top; rowY < bottom; rowY += 1) {
    while (nextEdge < edges.count && edges.topY[edges.order[nextEdge]] < rowY + 1) {
      active[activeCount] = edges.order[nextEdge];
      activeCount += 1;
      nextEdge += 1;
    }
    let kept = 0;
    for (let i = 0; i < activeCount; i += 1) {
      if (edges.bottomY[active[i]] > rowY) {
        active[kept] = active[i];
        kept += 1;
      }
    }
    activeCount = kept;
    if (activeCount < 2) continue;
    // The heights in this row where the set of edges changes.
    let heightCount = 0;
    heights[heightCount++] = rowY;
    heights[heightCount++] = rowY + 1;
    for (let i = 0; i < activeCount; i += 1) {
      const edge = active[i];
      if (edges.topY[edge] > rowY) heights[heightCount++] = edges.topY[edge];
      if (edges.bottomY[edge] < rowY + 1) heights[heightCount++] = edges.bottomY[edge];
    }
    const sorted = heights.subarray(0, heightCount).sort();
    const row = (rowY - top) * width;
    for (let h = 0; h + 1 < heightCount; h += 1) {
      const above = sorted[h];
      const below = sorted[h + 1];
      if (below <= above) continue;
      const middle = (above + below) / 2;
      // The edges across the whole strip, in the order a line through its middle meets them.
      let across = 0;
      for (let i = 0; i < activeCount; i += 1) {
        const edge = active[i];
        if (edges.topY[edge] > above || edges.bottomY[edge] < below) continue;
        const x = xAt(edge, middle);
        let slot = across - 1;
        while (slot >= 0 && crossings[slot] > x) {
          crossings[slot + 1] = crossings[slot];
          order[slot + 1] = order[slot];
          slot -= 1;
        }
        crossings[slot + 1] = x;
        order[slot + 1] = edge;
        across += 1;
      }
      let winding = 0;
      for (let i = 0; i < across - 1; i += 1) {
        winding += edges.direction[order[i]];
        if (!(evenOdd ? i % 2 === 0 : winding !== 0)) continue;
        const inner = order[i];
        const outer = order[i + 1];
        const [first, after] = coverSpan(Math.min(xAt(inner, above), xAt(inner, below)), Math.max(xAt(outer, above), xAt(outer, below)));
        const from = Math.max(0, first - left);
        const to = Math.min(width, after - left);
        for (let x = from; x < to; x += 1) data[row + x] = 255;
      }
    }
  }
  return { x0: left, y0: top, width, height: bottom - top, data };
}

/**
 * Fills polygons by scanline, on 16 sample lines per row of pixels.
 * 'touch' paints a pixel in full when a sample point of one of its sample lines is inside the shape: no smoothing, so
 * two shapes of one colour that meet leave no pale seam. It moves the points of the polygons onto whole pixels first.
 * 'coverage' gives each pixel the exact share of its 16 sample lines that the shape covers, 0 to 255: smooth edges, for text.
 * @param {Polygon[]} polygons  In device pixels.
 * @param {boolean} evenOdd  The even-odd rule; otherwise the nonzero winding rule.
 * @param {{x0: number, y0: number, x1: number, y1: number}} bounds  Nothing is painted outside.
 * @param {'touch' | 'coverage'} mode
 * @returns {Mask | null} null when nothing can be painted.
 */
export function fillPolygons(polygons, evenOdd, bounds, mode) {
  const touch = mode === 'touch';
  if (touch) snapToPixels(polygons);
  const box = boxOf(polygons);
  if (!(box.x1 >= box.x0)) return null;
  const left = Math.max(bounds.x0, Math.floor(box.x0));
  const top = Math.max(bounds.y0, Math.floor(box.y0));
  const right = Math.min(bounds.x1, Math.ceil(box.x1));
  const bottom = Math.min(bounds.y1, Math.ceil(box.y1));
  if (right <= left || bottom <= top) return null;
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8Array(width * height);
  const edges = buildEdges(polygons);
  // For coverage: partial holds the covered part of the pixels at the two ends of a span, steps where a run of whole pixels starts and ends.
  const partial = touch ? null : new Float32Array(width + 2);
  const steps = touch ? null : new Float32Array(width + 2);
  const active = new Int32Array(edges.count);
  const crossings = new Float64Array(edges.count);
  const directions = new Int8Array(edges.count);
  let activeCount = 0;
  let nextEdge = 0;
  for (let pixelY = 0; pixelY < height; pixelY += 1) {
    if (!touch) {
      partial.fill(0);
      steps.fill(0);
    }
    const row = pixelY * width;
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const sampleY = top + pixelY + (sample + 0.5) / SAMPLES;
      while (nextEdge < edges.count && edges.topY[edges.order[nextEdge]] <= sampleY) {
        active[activeCount] = edges.order[nextEdge];
        activeCount += 1;
        nextEdge += 1;
      }
      let kept = 0;
      for (let i = 0; i < activeCount; i += 1) {
        const edge = active[i];
        if (edges.bottomY[edge] > sampleY) {
          active[kept] = edge;
          kept += 1;
        }
      }
      activeCount = kept;
      if (activeCount < 2) continue;
      // Where each edge crosses this line, sorted by insertion: the order hardly changes from one line to the next.
      for (let i = 0; i < activeCount; i += 1) {
        const edge = active[i];
        const x = edges.topX[edge] + (sampleY - edges.topY[edge]) * edges.slope[edge];
        const direction = edges.direction[edge];
        let slot = i - 1;
        while (slot >= 0 && crossings[slot] > x) {
          crossings[slot + 1] = crossings[slot];
          directions[slot + 1] = directions[slot];
          slot -= 1;
        }
        crossings[slot + 1] = x;
        directions[slot + 1] = direction;
      }
      let winding = 0;
      for (let i = 0; i < activeCount - 1; i += 1) {
        winding += directions[i];
        const inside = evenOdd ? i % 2 === 0 : winding !== 0;
        if (!inside) continue;
        if (touch) {
          const [first, after] = touchSpan(crossings[i], crossings[i + 1]);
          const from = Math.max(0, first - left);
          const to = Math.min(width, after - left);
          for (let x = from; x < to; x += 1) data[row + x] = 255;
        } else {
          const from = Math.max(0, crossings[i] - left);
          const to = Math.min(width, crossings[i + 1] - left);
          if (to <= from) continue;
          const firstPixel = Math.floor(from);
          const lastPixel = Math.floor(to);
          if (firstPixel === lastPixel) {
            partial[firstPixel] += to - from;
          } else {
            partial[firstPixel] += firstPixel + 1 - from;
            partial[lastPixel] += to - lastPixel;
            steps[firstPixel + 1] += 1;
            steps[lastPixel] -= 1;
          }
        }
      }
    }
    if (!touch) {
      let whole = 0;
      for (let x = 0; x < width; x += 1) {
        whole += steps[x];
        const value = (partial[x] + whole) * (255 / SAMPLES);
        data[row + x] = value >= 255 ? 255 : value + 0.5;
      }
    }
  }
  return { x0: left, y0: top, width, height, data };
}

/** A shape that enters a cell by less than this much of the cell does not touch it: Ghostscript's coordinates have no finer step. */
const TOUCH_DEPTH = 0.001;

/** Corners closer than this are at the same height. */
const TOUCH_STRETCH = 1e-9;

/**
 * Finds the cells (pixels of a grid) that a shape touches at all, however little: a cell is painted in full when the
 * shape enters it by more than a thousandth of the cell. Unlike the 'touch' rule of fillPolygons, which looks at 16
 * sample lines, this misses no thin sliver. Between two corners of the shape the edges are straight, so the part of a
 * span that falls in a row is the span at its two ends, and the cells it touches run from the leftmost to the rightmost.
 * @param {Polygon[]} polygons  In cells.
 * @param {boolean} evenOdd  The even-odd rule; otherwise the nonzero winding rule.
 * @param {{x0: number, y0: number, x1: number, y1: number}} bounds  Nothing is painted outside.
 * @returns {Mask | null} 255 for each cell touched; null when nothing can be painted.
 */
export function fillTouching(polygons, evenOdd, bounds) {
  const box = boxOf(polygons);
  if (!(box.x1 >= box.x0)) return null;
  const left = Math.max(bounds.x0, Math.floor(box.x0));
  const top = Math.max(bounds.y0, Math.floor(box.y0));
  const right = Math.min(bounds.x1, Math.ceil(box.x1));
  const bottom = Math.min(bounds.y1, Math.ceil(box.y1));
  if (right <= left || bottom <= top) return null;
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8Array(width * height);
  const edges = buildEdges(polygons);
  // Every corner is the end of an edge: these are the heights where the spans stop being straight.
  const corners = Array.from(new Set([...edges.topY.subarray(0, edges.count), ...edges.bottomY.subarray(0, edges.count)])).sort((a, b) => a - b);
  const active = new Int32Array(edges.count);
  const ids = new Int32Array(edges.count);
  const crossings = new Float64Array(edges.count);
  let activeCount = 0;
  let nextEdge = 0;
  let nextCorner = 0;
  const xAt = (edge, y) => edges.topX[edge] + (y - edges.topY[edge]) * edges.slope[edge];
  for (let cellY = 0; cellY < height; cellY += 1) {
    const rowStart = top + cellY + TOUCH_DEPTH;
    const rowEnd = top + cellY + 1 - TOUCH_DEPTH;
    while (nextCorner < corners.length && corners[nextCorner] <= rowStart) nextCorner += 1;
    let from = rowStart;
    for (let corner = nextCorner; from < rowEnd; corner += 1) {
      const to = corner < corners.length && corners[corner] < rowEnd ? corners[corner] : rowEnd;
      // A stretch this thin holds no area: two corners at the same height can differ by rounding, and the edges between them are not both there.
      if (to - from > TOUCH_STRETCH) {
        const middle = (from + to) / 2;
        while (nextEdge < edges.count && edges.topY[edges.order[nextEdge]] < middle) {
          active[activeCount] = edges.order[nextEdge];
          activeCount += 1;
          nextEdge += 1;
        }
        let kept = 0;
        for (let i = 0; i < activeCount; i += 1) {
          if (edges.bottomY[active[i]] > middle) {
            active[kept] = active[i];
            kept += 1;
          }
        }
        activeCount = kept;
        // The edges across the middle of this stretch, left to right.
        for (let i = 0; i < activeCount; i += 1) {
          const edge = active[i];
          const x = xAt(edge, middle);
          let slot = i - 1;
          while (slot >= 0 && crossings[slot] > x) {
            crossings[slot + 1] = crossings[slot];
            ids[slot + 1] = ids[slot];
            slot -= 1;
          }
          crossings[slot + 1] = x;
          ids[slot + 1] = edge;
        }
        let winding = 0;
        for (let i = 0; i < activeCount - 1; i += 1) {
          winding += edges.direction[ids[i]];
          if (!(evenOdd ? i % 2 === 0 : winding !== 0)) continue;
          const first = Math.min(xAt(ids[i], from), xAt(ids[i], to));
          const last = Math.max(xAt(ids[i + 1], from), xAt(ids[i + 1], to));
          const fromCell = Math.max(0, Math.floor(first + TOUCH_DEPTH) - left);
          const toCell = Math.min(width, Math.ceil(last - TOUCH_DEPTH) - left);
          for (let x = fromCell; x < toCell; x += 1) data[cellY * width + x] = 255;
        }
      }
      from = to;
    }
  }
  return { x0: left, y0: top, width, height, data };
}

/**
 * Fills polygons for the glyphs of a Type 3 font: the 'touch' rule on a grid four times finer, then each pixel
 * gets the share of its 16 fine pixels that were painted. This is the ink Ghostscript gives such glyphs.
 * @param {Polygon[]} polygons  In device pixels.
 * @param {boolean} evenOdd
 * @param {{x0: number, y0: number, x1: number, y1: number}} bounds
 * @returns {Mask | null}
 */
export function fillPolygonsFine(polygons, evenOdd, bounds) {
  const FINE = 4;
  const scaled = polygons.map((polygon) => ({ points: polygon.points.map((value) => value * FINE), closed: polygon.closed }));
  const fine = fillPolygons(scaled, evenOdd, { x0: bounds.x0 * FINE, y0: bounds.y0 * FINE, x1: bounds.x1 * FINE, y1: bounds.y1 * FINE }, 'touch');
  if (!fine) return null;
  const left = Math.floor(fine.x0 / FINE);
  const top = Math.floor(fine.y0 / FINE);
  const right = Math.ceil((fine.x0 + fine.width) / FINE);
  const bottom = Math.ceil((fine.y0 + fine.height) / FINE);
  const width = right - left;
  const height = bottom - top;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < fine.height; y += 1) {
    for (let x = 0; x < fine.width; x += 1) {
      if (!fine.data[y * fine.width + x]) continue;
      const pixelX = Math.floor((fine.x0 + x) / FINE) - left;
      const pixelY = Math.floor((fine.y0 + y) / FINE) - top;
      data[pixelY * width + pixelX] += 1;
    }
  }
  const full = FINE * FINE;
  for (let i = 0; i < data.length; i += 1) data[i] = Math.min(255, Math.round((data[i] * 255) / full));
  return { x0: left, y0: top, width, height, data };
}

/**
 * @param {Polygon[]} polygons  In device pixels.
 * @returns {{x0: number, y0: number, x1: number, y1: number} | null} The rectangle, when the polygons are one
 *   rectangle with level and upright sides; otherwise null.
 */
export function asRectangle(polygons) {
  if (polygons.length !== 1) return null;
  const p = polygons[0].points;
  const corners = p.length / 2;
  // Four corners, or five when the last repeats the first.
  if (corners !== 4 && !(corners === 5 && p[0] === p[8] && p[1] === p[9])) return null;
  const upright = (p[0] === p[2] && p[3] === p[5] && p[4] === p[6] && p[7] === p[1])
    || (p[1] === p[3] && p[2] === p[4] && p[5] === p[7] && p[6] === p[0]);
  if (!upright) return null;
  const xs = [p[0], p[2], p[4], p[6]];
  const ys = [p[1], p[3], p[5], p[7]];
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/**
 * @param {number[]} points  A closed outline.
 * @returns {number[]} The same outline, turned the other way round when its signed area is negative, so that the
 *   pieces of a stroke all wind the same way and their union is what the nonzero rule fills.
 */
function windPositive(points) {
  let doubleArea = 0;
  for (let i = 0, corners = points.length / 2; i < corners; i += 1) {
    const next = (i + 1) % corners;
    doubleArea += points[2 * i] * points[2 * next + 1] - points[2 * next] * points[2 * i + 1];
  }
  if (doubleArea >= 0) return points;
  const reversed = [];
  for (let i = points.length / 2 - 1; i >= 0; i -= 1) reversed.push(points[2 * i], points[2 * i + 1]);
  return reversed;
}

/**
 * @param {number} centreX  In user space.
 * @param {number} centreY
 * @param {number} radius
 * @param {Matrix} matrix  User space to device.
 * @returns {number[]} A circle of 24 corners, in device pixels: a round cap, a round join or a dot.
 */
function circle(centreX, centreY, radius, matrix) {
  const CORNERS = 24;
  const points = [];
  for (let i = 0; i < CORNERS; i += 1) {
    const angle = (2 * Math.PI * i) / CORNERS;
    const [x, y] = apply(matrix, centreX + radius * Math.cos(angle), centreY + radius * Math.sin(angle));
    points.push(x, y);
  }
  return points;
}

/**
 * Cuts a line into its dashes (ISO 32000-1, 8.4.3.6).
 * @param {Polygon} polygon  In user space.
 * @param {number[]} dash  The lengths of dashes and gaps, in turn.
 * @param {number} phase  How far into the pattern the line starts.
 * @returns {Polygon[]} The dashes, each an open line. The polygon itself when the pattern has no length.
 */
function splitIntoDashes(polygon, dash, phase) {
  const total = dash.reduce((sum, length) => sum + length, 0);
  if (!(total > 0)) return [polygon];
  const points = polygon.points.slice();
  const flags = polygon.inside ? polygon.inside.slice() : [];
  if (polygon.closed) {
    points.push(points[0], points[1]);
    flags.push(Boolean(flags[0]));
  }
  const dashes = [];
  // A pattern of odd length is read twice, so that dashes and gaps swap on the second pass.
  const pattern = dash.length % 2 ? dash.concat(dash) : dash;
  let offset = phase % (total * (dash.length % 2 ? 2 : 1));
  let index = 0;
  let on = true;
  let remaining = pattern[0];
  while (offset > 0) {
    if (offset >= remaining) {
      offset -= remaining;
      index = (index + 1) % pattern.length;
      remaining = pattern[index];
      on = !on;
    } else {
      remaining -= offset;
      offset = 0;
    }
  }
  let current = on ? [points[0], points[1]] : null;
  let currentFlags = on ? [Boolean(flags[0])] : null;
  for (let i = 0; i + 3 < points.length; i += 2) {
    let fromX = points[i];
    let fromY = points[i + 1];
    const toX = points[i + 2];
    const toY = points[i + 3];
    let length = Math.hypot(toX - fromX, toY - fromY);
    while (length > remaining) {
      const share = remaining / length;
      fromX += (toX - fromX) * share;
      fromY += (toY - fromY) * share;
      length -= remaining;
      if (on) {
        current.push(fromX, fromY);
        currentFlags.push(false);
        dashes.push({ points: current, closed: false, inside: currentFlags });
        current = null;
      } else {
        current = [fromX, fromY];
        currentFlags = [false];
      }
      index = (index + 1) % pattern.length;
      remaining = pattern[index];
      on = !on;
      // A dash or gap of no length would never end.
      if (remaining <= 0) remaining = 1e-6;
    }
    remaining -= length;
    if (on) {
      current.push(toX, toY);
      currentFlags.push(Boolean(flags[i / 2 + 1]));
    }
  }
  if (on && current && current.length >= 4) dashes.push({ points: current, closed: false, inside: currentFlags });
  return dashes;
}

/**
 * How many pixels thick Ghostscript draws a straight line of the given thickness on the device. A line thinner than one
 * pixel is one pixel. Otherwise its edges go to pixel centres, and a pixel the edge touches is painted, so the line
 * has the width rounded (halves upwards) plus one: 1 to 1.49 pixels give 2, 1.5 to 2.49 give 3, and so on.
 * @param {number} thickness  In pixels.
 * @returns {number} A whole number of pixels, 1 or more.
 */
export function adjustedThickness(thickness) {
  return thickness < 1 ? 1 : Math.floor(thickness + 0.5) + 1;
}

/**
 * Stroke adjustment (ISO 32000-1, 10.6.5): the body of a straight piece of line that is horizontal or vertical on
 * the device has its two long edges moved to whole pixel edges, so that lines of one width print with one thickness
 * wherever they fall on the pixel grid. The thickness is adjustedThickness(); the line is centred on the same
 * centre, with a pixel edge going to the nearest whole number.
 * A body thinner than a pixel is one pixel thick whether or not adjustment is on.
 * @param {number[]} corners  The four device corners of the body, x then y: the first two and the last two are the long edges.
 * @param {boolean} adjust  Stroke adjustment is on; when it is not, only a body thinner than a pixel is moved.
 * @returns {number[]} The corners with the long edges on pixel edges, or the same array when the body is slanted, has no thickness, or is left as it is.
 */
export function snapStrokeBody(corners, adjust = true) {
  const xs = [corners[0], corners[2], corners[4], corners[6]];
  const ys = [corners[1], corners[3], corners[5], corners[7]];
  // Ghostscript holds points in 1/256 of a pixel: an edge that leans by less than that is straight.
  const level = (a, b) => Math.round(a * 256) === Math.round(b * 256);
  const horizontal = level(ys[0], ys[1]) && level(ys[2], ys[3]);
  const vertical = level(xs[0], xs[1]) && level(xs[2], xs[3]);
  if (!horizontal && !vertical) return corners;
  const across = horizontal ? ys : xs;
  const low = Math.min(...across);
  const high = Math.max(...across);
  if (!(high > low) || (!adjust && high - low >= 1)) return corners;
  // Ghostscript holds the centre in 1/256 of a pixel too: a line meant to be centred on a pixel edge is, whatever the matrix rounds to.
  const centre = Math.round(((low + high) / 2) * 256) / 256;
  const thickness = adjustedThickness(high - low);
  const snappedLow = Math.floor(centre - thickness / 2 + 0.5);
  const snappedHigh = snappedLow + thickness;
  const snapped = corners.slice();
  // The first two corners are one long edge and the last two the other; the edge with the lower coordinates goes to the lower pixel edge.
  const firstIsLow = across[0] + across[1] < across[2] + across[3];
  for (let i = horizontal ? 1 : 0; i < 8; i += 2) snapped[i] = (i < 4) === firstIsLow ? snappedLow : snappedHigh;
  return snapped;
}

/** A thin line does not paint its first pixel when it starts this far or further along the step (read from Ghostscript's pixels). */
const THIN_LINE_START = 0.8;
/** A thin line does not paint its last pixel when it ends less far than this along the step. */
const THIN_LINE_END = 0.3;

/**
 * A straight line thinner than a pixel, as Ghostscript draws it: one pixel for each step along the longer side of the
 * line, the one that holds the line at the middle of that step. A line is not made thicker where it is slanted.
 * The first and the last pixel are painted only when the line goes far enough into them (see the two limits above).
 * @param {number[]} from  The device point the line starts at, x then y.
 * @param {number[]} to  The device point it ends at.
 * @returns {Polygon[]} One small square inside each of those pixels, in device pixels.
 */
export function thinLinePolygons([fromX, fromY], [toX, toY]) {
  const alongX = Math.abs(toX - fromX) >= Math.abs(toY - fromY);
  const [start, end, otherStart, otherEnd] = alongX ? [fromX, toX, fromY, toY] : [fromY, toY, fromX, toX];
  const squares = [];
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  const first = Math.floor(low);
  const last = Math.floor(high);
  for (let step = first; step <= last; step += 1) {
    if (last > first && ((step === first && low - first >= THIN_LINE_START) || (step === last && high - last < THIN_LINE_END))) continue;
    const other = Math.floor(otherStart + ((step + 0.5 - start) * (otherEnd - otherStart)) / (end - start));
    const [x, y] = alongX ? [step, other] : [other, step];
    squares.push({ points: [x + 0.25, y + 0.25, x + 0.75, y + 0.25, x + 0.75, y + 0.75, x + 0.25, y + 0.75], closed: true });
  }
  return squares;
}

/**
 * The outline of a stroke, as closed polygons whose union, filled with the nonzero rule, is the stroke: one
 * rectangle per piece of line, and a shape for each cap and join (ISO 32000-1, 8.4.3). The line width and the
 * dashes are sizes in user space, so the outline is built there and then taken through the matrix.
 * @param {Polygon[]} userPolygons  The path in user space: flatten() with the identity matrix.
 * @param {Matrix} matrix  User space to device.
 * @param {{width: number, cap: number, join: number, miter: number, dash: number[], phase: number, adjust?: boolean}} line
 *   cap: 0 butt, 1 round, 2 square. join: 0 miter, 1 round, 2 bevel. miter: the miter limit.
 *   adjust: stroke adjustment is on (see snapStrokeBody); caps and joins are not moved.
 * @returns {Polygon[]} In device pixels.
 */
export function strokePolygons(userPolygons, matrix, { width, cap, join, miter, dash, phase, adjust = false }) {
  const outline = [];
  const half = width / 2;
  const add = (points) => outline.push({ points: windPositive(points), closed: true });
  const toDevice = (userPoints) => {
    const devicePoints = [];
    for (let i = 0; i < userPoints.length; i += 2) {
      const [x, y] = apply(matrix, userPoints[i], userPoints[i + 1]);
      devicePoints.push(x, y);
    }
    return devicePoints;
  };
  let lines = [];
  for (const polygon of userPolygons) {
    // A point repeated has no direction, so it is dropped; so is the last point of a closed line when it repeats the first.
    const points = [polygon.points[0], polygon.points[1]];
    const inside = [Boolean(polygon.inside?.[0])];
    for (let i = 2; i < polygon.points.length; i += 2) {
      if (polygon.points[i] !== points[points.length - 2] || polygon.points[i + 1] !== points[points.length - 1]) {
        points.push(polygon.points[i], polygon.points[i + 1]);
        inside.push(Boolean(polygon.inside?.[i / 2]));
      }
    }
    if (polygon.closed && points.length > 4 && points[0] === points[points.length - 2] && points[1] === points[points.length - 1]) {
      points.pop();
      points.pop();
      inside.pop();
    }
    lines.push({ points, closed: polygon.closed, inside });
  }
  if (dash && dash.length) lines = lines.flatMap((line) => splitIntoDashes(line, dash, phase));
  for (const line of lines) {
    const q = line.points;
    const corners = q.length / 2;
    if (corners === 1) {
      // A line of no length shows only its caps: a dot or a square.
      if (cap === 1) add(circle(q[0], q[1], half, matrix));
      else if (cap === 2) add(toDevice([q[0] - half, q[1] - half, q[0] + half, q[1] - half, q[0] + half, q[1] + half, q[0] - half, q[1] + half]));
      continue;
    }
    const pieces = line.closed ? corners : corners - 1;
    for (let i = 0; i < pieces; i += 1) {
      const next = (i + 1) % corners;
      let fromX = q[2 * i];
      let fromY = q[2 * i + 1];
      let toX = q[2 * next];
      let toY = q[2 * next + 1];
      const deltaX = toX - fromX;
      const deltaY = toY - fromY;
      const length = Math.hypot(deltaX, deltaY);
      if (length === 0) continue;
      // The direction of the piece, and its normal at half the line width.
      const directionX = deltaX / length;
      const directionY = deltaY / length;
      const normalX = -directionY * half;
      const normalY = directionX * half;
      if (!line.closed && cap === 2) {
        if (i === 0) {
          fromX -= directionX * half;
          fromY -= directionY * half;
        }
        if (i === pieces - 1) {
          toX += directionX * half;
          toY += directionY * half;
        }
      }
      const body = toDevice([fromX + normalX, fromY + normalY, toX + normalX, toY + normalY, toX - normalX, toY - normalY, fromX - normalX, fromY - normalY]);
      const snapped = snapStrokeBody(body, adjust);
      // A slanted piece thinner than a pixel is a line of one pixel a step, not a thin shape that touches two or three.
      const across = Math.abs((body[2] - body[0]) * (body[7] - body[1]) - (body[3] - body[1]) * (body[6] - body[0])) / Math.hypot(body[2] - body[0], body[3] - body[1]);
      if (snapped === body && across < 1) {
        const [startX, startY] = apply(matrix, q[2 * i], q[2 * i + 1]);
        const [endX, endY] = apply(matrix, q[2 * next], q[2 * next + 1]);
        outline.push(...thinLinePolygons([startX, startY], [endX, endY]));
      } else add(snapped);
      if (!line.closed && cap === 1) {
        if (i === 0) add(circle(q[0], q[1], half, matrix));
        if (i === pieces - 1) add(circle(q[2 * next], q[2 * next + 1], half, matrix));
      }
      // The join with the piece that follows, at the point where they meet.
      if (!(line.closed || i < pieces - 1)) continue;
      const after = (next + 1) % corners;
      const nextDeltaX = q[2 * after] - toX;
      const nextDeltaY = q[2 * after + 1] - toY;
      const nextLength = Math.hypot(nextDeltaX, nextDeltaY);
      if (nextLength === 0) continue;
      const nextDirectionX = nextDeltaX / nextLength;
      const nextDirectionY = nextDeltaY / nextLength;
      const cross = directionX * nextDirectionY - directionY * nextDirectionX;
      const dot = directionX * nextDirectionX + directionY * nextDirectionY;
      // Two pieces in one straight line need no join.
      if (Math.abs(cross) < 1e-9 && dot > 0) continue;
      // Inside a curve the pieces are joined with a bevel, as Ghostscript joins them, whatever the line join is.
      const kind = line.inside[next] ? 2 : join;
      if (kind === 1) {
        add(circle(toX, toY, half, matrix));
        continue;
      }
      // The join is on the outer side of the turn. (directionY, -directionX) is the normal to the right, and a turn
      // to the left (cross above 0) leaves its gap on the right.
      const side = cross > 0 ? 1 : -1;
      const outer1X = toX + side * (directionY * half);
      const outer1Y = toY + side * (-directionX * half);
      const outer2X = toX + side * (nextDirectionY * half);
      const outer2Y = toY + side * (-nextDirectionX * half);
      if (kind === 0) {
        // The miter is as long as half the width over the sine of half the angle between the pieces; past the limit the join is a bevel.
        const cosine = -dot;
        const sineOfHalf = Math.sqrt(Math.max(0, (1 - cosine) / 2));
        if (sineOfHalf > 1e-9 && 1 / sineOfHalf <= miter) {
          const towardsX = outer1X + outer2X - 2 * toX;
          const towardsY = outer1Y + outer2Y - 2 * toY;
          const towardsLength = Math.hypot(towardsX, towardsY);
          const miterLength = half / sineOfHalf;
          const tipX = toX + (towardsX / towardsLength) * miterLength;
          const tipY = toY + (towardsY / towardsLength) * miterLength;
          add(toDevice([toX, toY, outer1X, outer1Y, tipX, tipY, outer2X, outer2Y]));
          continue;
        }
      }
      add(toDevice([toX, toY, outer1X, outer1Y, outer2X, outer2Y]));
    }
  }
  return outline;
}
