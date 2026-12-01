// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { TrueType } from '../../src/raster/font.js';

/** Opcodes the tests write by name. */
export const OP = {
  SVTCAy: 0x00, SVTCAx: 0x01, SPVTCAy: 0x02, SPVTCAx: 0x03, SFVTCAy: 0x04, SFVTCAx: 0x05,
  RTG: 0x18, RTHG: 0x19, SMD: 0x1a, ELSE: 0x1b, JMPR: 0x1c, SCVTCI: 0x1d, DUP: 0x20, POP: 0x21, CLEAR: 0x22, SWAP: 0x23, DEPTH: 0x24,
  CINDEX: 0x25, MINDEX: 0x26, LOOPCALL: 0x2a, CALL: 0x2b, FDEF: 0x2c, ENDF: 0x2d, MDAP0: 0x2e, MDAP1: 0x2f, IUPy: 0x30, IUPx: 0x31,
  SHP1: 0x33, SHPIX: 0x38, IP: 0x39, MSIRP0: 0x3a, ALIGNRP: 0x3c, RTDG: 0x3d, MIAP0: 0x3e, MIAP1: 0x3f, WS: 0x42, RS: 0x43,
  WCVTP: 0x44, RCVT: 0x45, GC0: 0x46, MPPEM: 0x4b, LT: 0x50, LTEQ: 0x51, GT: 0x52, GTEQ: 0x53, EQ: 0x54, NEQ: 0x55, ODD: 0x56, EVEN: 0x57,
  IF: 0x58, EIF: 0x59, AND: 0x5a, OR: 0x5b, NOT: 0x5c, DELTAP1: 0x5d, ADD: 0x60, SUB: 0x61, DIV: 0x62, MUL: 0x63, ABS: 0x64, NEG: 0x65,
  FLOOR: 0x66, CEILING: 0x67, ROUND0: 0x68, SROUND: 0x76, JROT: 0x78, JROF: 0x79, RUTG: 0x7c, RDTG: 0x7d, ROFF: 0x7a, DELTAC1: 0x73,
  GETINFO: 0x88, IDEF: 0x89, ROLL: 0x8a, MAX: 0x8b, MIN: 0x8c,
};

/** MDRP with its flags: rp0 set (16), minimum distance (8), rounding (4). */
export const mdrp = (setRp0, minimum, round) => 0xc0 | (setRp0 ? 16 : 0) | (minimum ? 8 : 0) | (round ? 4 : 0);
/** MIRP with the same flags. */
export const mirp = (setRp0, minimum, round) => 0xe0 | (setRp0 ? 16 : 0) | (minimum ? 8 : 0) | (round ? 4 : 0);

/**
 * Code that pushes numbers: NPUSHW, which takes any 16 bit number.
 * @param {...number} values
 * @returns {number[]}
 */
export function push(...values) {
  const bytes = [0x41, values.length];
  for (const value of values) bytes.push((value >> 8) & 0xff, value & 0xff);
  return bytes;
}

/**
 * A simple glyph as the font file stores it, every coordinate as a two byte difference.
 * @param {{x: number, y: number, on?: boolean}[][]} contours
 * @param {number[]} instructions
 * @returns {Buffer}
 */
function simpleGlyph(contours, instructions) {
  const points = contours.flat();
  const parts = [];
  const u16 = (value) => { const b = Buffer.alloc(2); b.writeUInt16BE(value & 0xffff); parts.push(b); };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  u16(contours.length);
  u16(Math.min(...xs));
  u16(Math.min(...ys));
  u16(Math.max(...xs));
  u16(Math.max(...ys));
  let last = -1;
  for (const contour of contours) { last += contour.length; u16(last); }
  u16(instructions.length);
  parts.push(Buffer.from(instructions));
  // Flag 1 is on the curve; neither of the byte flags is set, so each difference takes two bytes.
  parts.push(Buffer.from(points.map((p) => (p.on === false ? 0 : 1))));
  let before = 0;
  for (const x of xs) { u16(x - before); before = x; }
  before = 0;
  for (const y of ys) { u16(y - before); before = y; }
  return Buffer.concat(parts);
}

/**
 * A composite glyph of whole parts moved by offsets.
 * @param {{glyph: number, dx: number, dy: number}[]} parts
 * @param {number[]} instructions
 * @returns {Buffer}
 */
function compositeGlyph(parts, instructions) {
  const out = [];
  const u16 = (value) => out.push((value >> 8) & 0xff, value & 0xff);
  u16(0xffff);
  u16(0); u16(0); u16(0); u16(0);
  parts.forEach((part, i) => {
    // Words, as offsets, round them to the grid; more parts follow, and the last has instructions after it.
    const last = i === parts.length - 1;
    u16(0x0001 | 0x0002 | 0x0004 | (last ? (instructions.length ? 0x0100 : 0) : 0x0020));
    u16(part.glyph);
    u16(part.dx);
    u16(part.dy);
  });
  if (instructions.length) { u16(instructions.length); out.push(...instructions); }
  return Buffer.from(out);
}

/**
 * Builds a TrueType font file from a description. Only the tables that outlines and instructions need are written.
 * @param {object} description
 * @param {number} [description.unitsPerEm]
 * @param {({contours: {x: number, y: number, on?: boolean}[][], instructions?: number[]} | {parts: {glyph: number, dx: number, dy: number}[], instructions?: number[]})[]} description.glyphs
 * @param {number[]} [description.fpgm]
 * @param {number[]} [description.prep]
 * @param {number[]} [description.cvt]  Control values in font units.
 * @param {number} [description.maxStack]
 * @param {number} [description.flags]  The head flags; bit 3 asks for whole pixels per em.
 * @param {number} [description.advance]
 * @returns {Buffer}
 */
export function buildFont({ unitsPerEm = 1000, glyphs, fpgm = [], prep = [], cvt = [], maxStack = 64, flags = 0, advance = 600 }) {
  const glyphData = glyphs.map((glyph) => (glyph.parts ? compositeGlyph(glyph.parts, glyph.instructions ?? []) : simpleGlyph(glyph.contours, glyph.instructions ?? [])));
  const padded = glyphData.map((data) => (data.length % 4 ? Buffer.concat([data, Buffer.alloc(4 - (data.length % 4))]) : data));
  const loca = Buffer.alloc((glyphs.length + 1) * 4);
  let offset = 0;
  padded.forEach((data, i) => { loca.writeUInt32BE(offset, i * 4); offset += data.length; });
  loca.writeUInt32BE(offset, glyphs.length * 4);
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt32BE(0x5f0f3cf5, 12);
  head.writeUInt16BE(flags, 16);
  head.writeUInt16BE(unitsPerEm, 18);
  head.writeInt16BE(1, 50);
  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeUInt16BE(glyphs.length, 34);
  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0);
  maxp.writeUInt16BE(glyphs.length, 4);
  maxp.writeUInt16BE(8, 16);
  maxp.writeUInt16BE(16, 18);
  maxp.writeUInt16BE(16, 20);
  maxp.writeUInt16BE(maxStack, 24);
  // The left side bearing of a glyph is its left edge, as in a real font, so that the glyph stays where it is drawn.
  const hmtx = Buffer.alloc(glyphs.length * 4);
  glyphs.forEach((glyph, i) => {
    hmtx.writeUInt16BE(advance, i * 4);
    hmtx.writeInt16BE(glyph.contours ? Math.min(...glyph.contours.flat().map((p) => p.x)) : 0, i * 4 + 2);
  });
  const cvtTable = Buffer.alloc(cvt.length * 2);
  cvt.forEach((value, i) => cvtTable.writeInt16BE(value, i * 2));
  const tables = { head, hhea, maxp, hmtx, loca, glyf: Buffer.concat(padded) };
  if (fpgm.length) tables.fpgm = Buffer.from(fpgm);
  if (prep.length) tables.prep = Buffer.from(prep);
  if (cvt.length) tables['cvt '] = cvtTable;
  const tags = Object.keys(tables).sort();
  const directory = Buffer.alloc(12 + tags.length * 16);
  directory.writeUInt32BE(0x00010000, 0);
  directory.writeUInt16BE(tags.length, 4);
  let at = directory.length;
  const bodies = [];
  tags.forEach((tag, i) => {
    const record = 12 + i * 16;
    directory.write(tag, record, 'latin1');
    directory.writeUInt32BE(at, record + 8);
    directory.writeUInt32BE(tables[tag].length, record + 12);
    const body = tables[tag].length % 4 ? Buffer.concat([tables[tag], Buffer.alloc(4 - (tables[tag].length % 4))]) : tables[tag];
    bodies.push(body);
    at += body.length;
  });
  return Buffer.concat([directory, ...bodies]);
}

/**
 * @param {Parameters<typeof buildFont>[0]} description
 * @returns {TrueType}
 */
export const fontOf = (description) => new TrueType(buildFont(description));
