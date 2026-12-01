// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Reads the outlines of a TrueType font: the 'glyf' table, simple and composite glyphs. Written from the
// TrueType and OpenType specifications that Apple and Microsoft publish.

import { RasterError } from './error.js';

/**
 * One point of a contour. A point off the curve is the control point of a quadratic curve.
 * @typedef {{x: number, y: number, on: boolean}} ContourPoint
 */

/**
 * A glyph as the font stores it.
 * @typedef {{composite: false, xMin: number, ends: number[], xs: number[], ys: number[], on: boolean[], instructions: Buffer}
 *   | {composite: true, xMin: number, parts: {flags: number, glyph: number, first: number, second: number, xx: number, xy: number, yx: number, yy: number}[], instructions: Buffer}} RawGlyph
 */

/** The flags of a point in a simple glyph. */
const ON_CURVE = 1;
const X_IS_BYTE = 2;
const Y_IS_BYTE = 4;
const REPEAT = 8;
const X_SAME_OR_POSITIVE = 16;
const Y_SAME_OR_POSITIVE = 32;

/** The flags of a part of a composite glyph. */
const ARGS_ARE_WORDS = 1;
const ARGS_ARE_OFFSETS = 2;
const HAS_SCALE = 8;
const MORE_PARTS = 0x20;
const HAS_X_AND_Y_SCALE = 0x40;
const HAS_TWO_BY_TWO = 0x80;
const HAS_INSTRUCTIONS = 0x100;

/** A composite glyph may be made of composite glyphs; a font that goes deeper than this is taken to loop. */
const MAX_DEPTH = 6;

/** The glyph outlines of one TrueType font file. */
export class TrueType {
  /**
   * @param {Buffer} bytes  The font file: a TrueType font, or the first font of a collection.
   */
  constructor(bytes) {
    this.bytes = bytes;
    const start = bytes.toString('latin1', 0, 4) === 'ttcf' ? bytes.readUInt32BE(12) : 0;
    const tableCount = bytes.readUInt16BE(start + 4);
    /** Where each table starts, by its four-letter tag. @type {Record<string, number>} */
    this.tables = {};
    /** How long each table is, by its four-letter tag. @type {Record<string, number>} */
    this.tableLengths = {};
    for (let i = 0; i < tableCount; i += 1) {
      const record = start + 12 + i * 16;
      const tag = bytes.toString('latin1', record, record + 4);
      this.tables[tag] = bytes.readUInt32BE(record + 8);
      this.tableLengths[tag] = bytes.readUInt32BE(record + 12);
    }
    const head = this.tables.head;
    /** How many font units make one em. @type {number} */
    this.unitsPerEm = bytes.readUInt16BE(head + 18);
    this.longOffsets = bytes.readInt16BE(head + 50) === 1;
    this.glyphCount = bytes.readUInt16BE(this.tables.maxp + 4);
    /** @type {Map<number, import('./geom.js').PathSegment[]>} */
    this.outlines = new Map();
  }

  /**
   * @param {number} glyph
   * @returns {number} Where the glyph starts in the 'glyf' table, from the 'loca' table.
   */
  offsetOf(glyph) {
    const loca = this.tables.loca;
    return this.longOffsets ? this.bytes.readUInt32BE(loca + glyph * 4) : this.bytes.readUInt16BE(loca + glyph * 2) * 2;
  }

  /**
   * Reads one glyph as the font stores it: points in font units, or the parts of a composite, and the hinting program.
   * @param {number} glyph
   * @returns {RawGlyph | null} Null for a glyph that draws nothing.
   */
  rawGlyph(glyph) {
    if (glyph >= this.glyphCount) return null;
    const { bytes } = this;
    const start = this.offsetOf(glyph);
    if (this.offsetOf(glyph + 1) <= start) return null;
    let at = this.tables.glyf + start;
    const contourCount = bytes.readInt16BE(at);
    // The bounding box follows; only its left side is kept, for the phantom points of the hinting program.
    const xMin = bytes.readInt16BE(at + 2);
    at += 10;
    if (contourCount < 0) return this.rawComposite(at, xMin);

    const ends = [];
    for (let i = 0; i < contourCount; i += 1) {
      ends.push(bytes.readUInt16BE(at));
      at += 2;
    }
    const pointCount = contourCount ? ends[contourCount - 1] + 1 : 0;
    const instructionLength = bytes.readUInt16BE(at);
    const instructions = bytes.subarray(at + 2, at + 2 + instructionLength);
    at += 2 + instructionLength;
    const flags = [];
    while (flags.length < pointCount) {
      const flag = bytes[at];
      at += 1;
      flags.push(flag);
      if (flag & REPEAT) {
        let repeats = bytes[at];
        at += 1;
        while (repeats > 0) {
          flags.push(flag);
          repeats -= 1;
        }
      }
    }
    // Each coordinate is stored as its difference from the one before: one byte with its sign in a flag, or two bytes, or nothing when it is the same.
    const readCoordinates = (isByte, sameOrPositive) => {
      const values = [];
      let value = 0;
      for (let i = 0; i < pointCount; i += 1) {
        const flag = flags[i];
        if (flag & isByte) {
          const delta = bytes[at];
          at += 1;
          value += flag & sameOrPositive ? delta : -delta;
        } else if (!(flag & sameOrPositive)) {
          value += bytes.readInt16BE(at);
          at += 2;
        }
        values.push(value);
      }
      return values;
    };
    const xs = readCoordinates(X_IS_BYTE, X_SAME_OR_POSITIVE);
    const ys = readCoordinates(Y_IS_BYTE, Y_SAME_OR_POSITIVE);
    return { composite: false, xMin, ends, xs, ys, on: flags.map((flag) => !!(flag & ON_CURVE)), instructions };
  }

  /**
   * @param {number} start  Where the list of parts starts.
   * @param {number} xMin
   * @returns {RawGlyph}
   */
  rawComposite(start, xMin) {
    const { bytes } = this;
    const fixed = (offset) => bytes.readInt16BE(offset) / 16384;
    const parts = [];
    let at = start;
    let flags;
    do {
      flags = bytes.readUInt16BE(at);
      const part = bytes.readUInt16BE(at + 2);
      at += 4;
      let first;
      let second;
      if (flags & ARGS_ARE_WORDS) {
        first = flags & ARGS_ARE_OFFSETS ? bytes.readInt16BE(at) : bytes.readUInt16BE(at);
        second = flags & ARGS_ARE_OFFSETS ? bytes.readInt16BE(at + 2) : bytes.readUInt16BE(at + 2);
        at += 4;
      } else {
        first = flags & ARGS_ARE_OFFSETS ? bytes.readInt8(at) : bytes[at];
        second = flags & ARGS_ARE_OFFSETS ? bytes.readInt8(at + 1) : bytes[at + 1];
        at += 2;
      }
      // The two by two matrix [xx xy; yx yy] of the part; the identity unless the glyph gives a scale.
      let xx = 1;
      let xy = 0;
      let yx = 0;
      let yy = 1;
      if (flags & HAS_SCALE) {
        xx = fixed(at);
        yy = xx;
        at += 2;
      } else if (flags & HAS_X_AND_Y_SCALE) {
        xx = fixed(at);
        yy = fixed(at + 2);
        at += 4;
      } else if (flags & HAS_TWO_BY_TWO) {
        xx = fixed(at);
        xy = fixed(at + 2);
        yx = fixed(at + 4);
        yy = fixed(at + 6);
        at += 8;
      }
      parts.push({ flags, glyph: part, first, second, xx, xy, yx, yy });
    } while (flags & MORE_PARTS);
    let instructions = Buffer.alloc(0);
    if (flags & HAS_INSTRUCTIONS) instructions = bytes.subarray(at + 2, at + 2 + bytes.readUInt16BE(at));
    return { composite: true, xMin, parts, instructions };
  }

  /**
   * @param {number} glyph
   * @param {number} [depth]  How many composite glyphs this one is inside of.
   * @returns {ContourPoint[][]} The contours of the glyph, in font units. None for a glyph that draws nothing.
   */
  contours(glyph, depth = 0) {
    if (depth > MAX_DEPTH) return [];
    const raw = this.rawGlyph(glyph);
    if (!raw) return [];
    if (raw.composite) return this.compositeContours(raw, depth);
    const contours = [];
    let first = 0;
    for (const last of raw.ends) {
      const contour = [];
      for (let i = first; i <= last; i += 1) contour.push({ x: raw.xs[i], y: raw.ys[i], on: raw.on[i] });
      contours.push(contour);
      first = last + 1;
    }
    return contours;
  }

  /**
   * The contours of a composite glyph: those of its parts, each moved and scaled as the glyph says.
   * @param {RawGlyph} raw
   * @param {number} depth
   * @returns {ContourPoint[][]}
   */
  compositeContours(raw, depth) {
    const contours = [];
    for (const { flags, glyph: part, first: moveX, second: moveY, xx, xy, yx, yy } of raw.parts) {
      if (!(flags & ARGS_ARE_OFFSETS)) throw new RasterError('TrueType composite glyph placed by matching points');
      for (const contour of this.contours(part, depth + 1)) {
        contours.push(contour.map((point) => ({ x: xx * point.x + yx * point.y + moveX, y: xy * point.x + yy * point.y + moveY, on: point.on })));
      }
    }
    return contours;
  }

  /**
   * @param {number} glyph
   * @returns {import('./geom.js').PathSegment[]} The outline as a path in font units, with no hinting.
   */
  outline(glyph) {
    if (this.outlines.has(glyph)) return this.outlines.get(glyph);
    const path = pathOfContours(this.contours(glyph));
    this.outlines.set(glyph, path);
    return path;
  }
}

/**
 * @param {ContourPoint[][]} contours  Points on and off the curve, in any unit.
 * @returns {import('./geom.js').PathSegment[]} The outline as a path in that unit. A quadratic curve is written
 *   as the cubic curve that is the same curve, since a path knows only cubics.
 */
export function pathOfContours(contours) {
  const path = [];
  for (const contour of contours) {
    if (contour.length < 2) continue;
    // The path starts at the first point on the curve. When there is none, it starts midway between the first two control points.
    let points;
    let start;
    const firstOn = contour.findIndex((point) => point.on);
    if (firstOn >= 0) {
      start = contour[firstOn];
      points = contour.slice(firstOn + 1).concat(contour.slice(0, firstOn));
    } else {
      start = { x: (contour[0].x + contour[1].x) / 2, y: (contour[0].y + contour[1].y) / 2 };
      points = contour.slice(1).concat(contour[0]);
    }
    path.push(['m', start.x, start.y]);
    let currentX = start.x;
    let currentY = start.y;
    const curveTo = (controlX, controlY, x, y) => {
      path.push(['c', currentX + (2 / 3) * (controlX - currentX), currentY + (2 / 3) * (controlY - currentY), x + (2 / 3) * (controlX - x), y + (2 / 3) * (controlY - y), x, y]);
      currentX = x;
      currentY = y;
    };
    let control = null;
    for (const point of points) {
      if (point.on) {
        if (control) {
          curveTo(control.x, control.y, point.x, point.y);
          control = null;
        } else {
          path.push(['l', point.x, point.y]);
          currentX = point.x;
          currentY = point.y;
        }
      } else {
        // Two control points in a row have a point on the curve midway between them, which the font leaves out.
        if (control) curveTo(control.x, control.y, (control.x + point.x) / 2, (control.y + point.y) / 2);
        control = point;
      }
    }
    if (control) curveTo(control.x, control.y, start.x, start.y);
    path.push(['h']);
  }
  return path;
}
