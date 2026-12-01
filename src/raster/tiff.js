// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Writes a CMYK TIFF, from the TIFF 6.0 specification and Adobe's note on Deflate compression.

import { deflateSync } from 'node:zlib';

/** The types of a TIFF field. */
const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const UNDEFINED = 7;

/** One entry of the image file directory takes 12 bytes. */
const ENTRY_BYTES = 12;

/** A value longer than four bytes starts on a word boundary, so an odd length gets one byte of padding. */
const padded = (length) => length + (length % 2);

/**
 * Writes one page as a CMYK TIFF: four inks of 8 bits per pixel, the inks of a pixel together, Deflate compressed,
 * with the resolution, the program that wrote it and the ICC profile inside.
 * The pixels come as data, and are then one strip; or as strips, already compressed, for a page that is never
 * held whole in memory.
 * @param {object} page
 * @param {number} page.width  Pixels.
 * @param {number} page.height  Pixels.
 * @param {Uint8Array} [page.data]  width * height * 4 bytes, rows from the top, 255 for full ink.
 * @param {Uint8Array[]} [page.strips]  The same pixels in strips of rowsPerStrip rows, each compressed with Deflate.
 * @param {number} [page.rowsPerStrip]  With strips: how many rows each holds; the last may hold fewer.
 * @param {number} page.dpi  The resolution, written as a whole number of dots per inch.
 * @param {Uint8Array} page.profile  The ICC profile to embed.
 * @param {string} page.software  The text of the Software tag.
 * @returns {Buffer}
 */
export function writeTiff({ width, height, data, strips, rowsPerStrip, dpi, profile, software }) {
  const pieces = strips ?? [deflateSync(data, { level: 6 })];
  const stripCount = pieces.length;
  const softwareText = Buffer.from(`${software}\0`, 'latin1');

  // The file: the header, the directory, then the values too long for an entry (the bits per sample, the two
  // resolutions, the software, the profile, and the tables of strip offsets and lengths when there are several strips), then the strips.
  const ENTRIES = 15;
  const directoryAt = 8;
  const bitsAt = directoryAt + 2 + ENTRIES * ENTRY_BYTES + 4;
  const resolutionAt = bitsAt + 8;
  const softwareAt = resolutionAt + 16;
  const profileAt = softwareAt + padded(softwareText.length);
  const tablesAt = profileAt + padded(profile.length);
  const stripsAt = tablesAt + (stripCount > 1 ? 8 * stripCount : 0);
  const offsets = [];
  let end = stripsAt;
  for (const piece of pieces) {
    offsets.push(end);
    end += padded(piece.length);
  }

  // With one strip, its offset and its length fit in their entries; with several, the entries point to the tables.
  const entries = [
    { tag: 256, type: LONG, count: 1, value: width }, // ImageWidth
    { tag: 257, type: LONG, count: 1, value: height }, // ImageLength
    { tag: 258, type: SHORT, count: 4, value: bitsAt }, // BitsPerSample
    { tag: 259, type: SHORT, count: 1, value: 8 }, // Compression: Deflate
    { tag: 262, type: SHORT, count: 1, value: 5 }, // PhotometricInterpretation: separated, that is CMYK
    { tag: 273, type: LONG, count: stripCount, value: stripCount > 1 ? tablesAt : stripsAt }, // StripOffsets
    { tag: 277, type: SHORT, count: 1, value: 4 }, // SamplesPerPixel
    { tag: 278, type: LONG, count: 1, value: stripCount > 1 ? rowsPerStrip : height }, // RowsPerStrip
    { tag: 279, type: LONG, count: stripCount, value: stripCount > 1 ? tablesAt + 4 * stripCount : pieces[0].length }, // StripByteCounts
    { tag: 282, type: RATIONAL, count: 1, value: resolutionAt }, // XResolution
    { tag: 283, type: RATIONAL, count: 1, value: resolutionAt + 8 }, // YResolution
    { tag: 296, type: SHORT, count: 1, value: 2 }, // ResolutionUnit: inch
    { tag: 305, type: ASCII, count: softwareText.length, value: softwareAt }, // Software
    { tag: 332, type: SHORT, count: 1, value: 1 }, // InkSet: CMYK
    { tag: 34675, type: UNDEFINED, count: profile.length, value: profileAt }, // ICC profile
  ];

  const out = Buffer.alloc(end);
  // 'II' for little-endian, then 42, then where the directory is.
  out.write('II', 0, 'latin1');
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(directoryAt, 4);
  out.writeUInt16LE(entries.length, directoryAt);
  entries.forEach((entry, index) => {
    const at = directoryAt + 2 + index * ENTRY_BYTES;
    out.writeUInt16LE(entry.tag, at);
    out.writeUInt16LE(entry.type, at + 2);
    out.writeUInt32LE(entry.count, at + 4);
    if (entry.type === SHORT && entry.count === 1) out.writeUInt16LE(entry.value, at + 8);
    else out.writeUInt32LE(entry.value, at + 8);
  });
  for (let ink = 0; ink < 4; ink += 1) out.writeUInt16LE(8, bitsAt + ink * 2);
  const resolution = Math.round(dpi);
  out.writeUInt32LE(resolution, resolutionAt);
  out.writeUInt32LE(1, resolutionAt + 4);
  out.writeUInt32LE(resolution, resolutionAt + 8);
  out.writeUInt32LE(1, resolutionAt + 12);
  softwareText.copy(out, softwareAt);
  Buffer.from(profile).copy(out, profileAt);
  pieces.forEach((piece, index) => {
    Buffer.from(piece.buffer, piece.byteOffset, piece.length).copy(out, offsets[index]);
    if (stripCount > 1) {
      out.writeUInt32LE(offsets[index], tablesAt + 4 * index);
      out.writeUInt32LE(piece.length, tablesAt + 4 * stripCount + 4 * index);
    }
  });
  return out;
}
