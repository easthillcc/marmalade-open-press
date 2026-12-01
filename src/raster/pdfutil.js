// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Reads the streams of a PDF for the rasteriser: the stream filters (ISO 32000-1, 7.4), and the content and the
// resources of a page.

import { inflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFNumber } from 'pdf-lib';
import { name } from '../pdf.js';
import { RasterError } from './error.js';

/**
 * A filter that decodeStream leaves to its caller, because it packs an image and not just bytes: DCTDecode, JPXDecode and the like.
 * @typedef {{name: string, parms: import('pdf-lib').PDFObject | undefined}} ImageFilter
 */

/**
 * Undoes the filters of a stream that only pack bytes: Flate, LZW, ASCIIHex, ASCII85 and RunLength, with their predictors.
 * @param {import('pdf-lib').PDFRawStream} stream
 * @returns {{bytes: Buffer, remaining: ImageFilter[]}} The bytes, and the filters that are still on them, in order.
 */
export function decodeStream(stream) {
  const { dict } = stream;
  const filter = dict.lookup(name('Filter'));
  let filters = [];
  if (filter instanceof PDFArray) filters = filter.asArray().map((item) => dict.context.lookup(item).decodeText());
  else if (filter !== undefined) filters = [filter.decodeText()];
  const parms = dict.lookup(name('DecodeParms'));
  let parmsList = [];
  if (parms instanceof PDFArray) parmsList = parms.asArray().map((item) => dict.context.lookup(item));
  else if (parms !== undefined) parmsList = [parms];

  let bytes = Buffer.from(stream.contents);
  const remaining = [];
  for (let i = 0; i < filters.length; i += 1) {
    const filterName = filters[i];
    const filterParms = parmsList[i];
    if (filterName === 'FlateDecode' || filterName === 'Fl') {
      bytes = inflateSync(bytes);
      if (filterParms instanceof PDFDict) bytes = undoPredictor(bytes, filterParms);
    } else if (filterName === 'LZWDecode' || filterName === 'LZW') {
      const earlyChange = filterParms instanceof PDFDict ? filterParms.lookup(name('EarlyChange')) : undefined;
      bytes = lzw(bytes, earlyChange instanceof PDFNumber ? earlyChange.asNumber() : 1);
      if (filterParms instanceof PDFDict) bytes = undoPredictor(bytes, filterParms);
    } else if (filterName === 'ASCIIHexDecode' || filterName === 'AHx') {
      bytes = asciiHex(bytes);
    } else if (filterName === 'ASCII85Decode' || filterName === 'A85') {
      bytes = ascii85(bytes);
    } else if (filterName === 'RunLengthDecode' || filterName === 'RL') {
      bytes = runLength(bytes);
    } else {
      remaining.push({ name: filterName, parms: filterParms });
    }
  }
  return { bytes, remaining };
}

/**
 * Undoes the predictor of a Flate or LZW stream (ISO 32000-1, 7.4.4.4): each byte was stored as its difference
 * from a neighbour. Predictor 2 is the one of TIFF; 10 and above are the five of PNG, named at the start of each row.
 * @param {Buffer} bytes
 * @param {PDFDict} parms  The DecodeParms of the filter.
 * @returns {Buffer}
 */
function undoPredictor(bytes, parms) {
  const numberAt = (key, fallback) => {
    const value = parms.lookup(name(key));
    return value instanceof PDFNumber ? value.asNumber() : fallback;
  };
  const predictor = numberAt('Predictor', 1);
  const colours = numberAt('Colors', 1);
  const bitsPerComponent = numberAt('BitsPerComponent', 8);
  const columns = numberAt('Columns', 1);
  if (predictor === 2) {
    if (bitsPerComponent !== 8) throw new RasterError(`TIFF predictor with ${bitsPerComponent} bits per component`);
    const out = Buffer.from(bytes);
    const rowBytes = colours * columns;
    for (let row = 0; row + rowBytes <= out.length; row += rowBytes) {
      for (let i = colours; i < rowBytes; i += 1) out[row + i] = (out[row + i] + out[row + i - colours]) & 255;
    }
    return out;
  }
  if (predictor < 10) return bytes;
  const bytesPerPixel = Math.max(1, (colours * bitsPerComponent) >> 3);
  const rowBytes = (colours * bitsPerComponent * columns + 7) >> 3;
  const rows = Math.floor(bytes.length / (rowBytes + 1));
  const out = Buffer.alloc(rows * rowBytes);
  for (let row = 0; row < rows; row += 1) {
    const kind = bytes[row * (rowBytes + 1)];
    const source = row * (rowBytes + 1) + 1;
    const target = row * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const stored = bytes[source + i];
      const left = i >= bytesPerPixel ? out[target + i - bytesPerPixel] : 0;
      const above = row > 0 ? out[target - rowBytes + i] : 0;
      const aboveLeft = i >= bytesPerPixel && row > 0 ? out[target - rowBytes + i - bytesPerPixel] : 0;
      let value;
      if (kind === 0) value = stored;
      else if (kind === 1) value = stored + left;
      else if (kind === 2) value = stored + above;
      else if (kind === 3) value = stored + ((left + above) >> 1);
      else {
        // Paeth: the neighbour nearest to left + above - aboveLeft.
        const estimate = left + above - aboveLeft;
        const toLeft = Math.abs(estimate - left);
        const toAbove = Math.abs(estimate - above);
        const toAboveLeft = Math.abs(estimate - aboveLeft);
        let nearest = aboveLeft;
        if (toLeft <= toAbove && toLeft <= toAboveLeft) nearest = left;
        else if (toAbove <= toAboveLeft) nearest = above;
        value = stored + nearest;
      }
      out[target + i] = value & 255;
    }
  }
  return out;
}

/**
 * @param {import('pdf-lib').PDFPage} page
 * @returns {Buffer} The content of the page as one run of bytes: its content streams decoded, with a line end after each.
 */
export function pageContent(page) {
  const contents = page.node.lookup(name('Contents'));
  const streams = contents instanceof PDFArray ? contents.asArray().map((item) => page.node.context.lookup(item)) : [contents];
  return Buffer.concat(streams.flatMap((stream) => [decodeStream(stream).bytes, Buffer.from('\n')]));
}

/**
 * @param {import('pdf-lib').PDFPage} page
 * @returns {PDFDict | undefined} The resources of the page: its own, or the nearest ones up the page tree.
 */
export function pageResources(page) {
  let node = page.node;
  while (node) {
    const resources = node.lookup(name('Resources'));
    if (resources) return resources;
    node = node.lookup(name('Parent'));
  }
  return undefined;
}

/**
 * ASCIIHexDecode: pairs of hexadecimal digits up to '>', white space skipped, the last digit padded with 0.
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
function asciiHex(bytes) {
  let digits = '';
  for (const byte of bytes) {
    if (byte === 0x3e) break;
    if (byte > 32) digits += String.fromCharCode(byte);
  }
  if (digits.length % 2) digits += '0';
  return Buffer.from(digits, 'hex');
}

/**
 * ASCII85Decode: five characters from '!' to 'u' make four bytes, 'z' stands for four zero bytes, '~' ends the data.
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
function ascii85(bytes) {
  const out = [];
  const valueOf = (group) => {
    let value = 0;
    for (const digit of group) value = value * 85 + digit;
    return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  };
  let group = [];
  // Some writers put '<~' in front.
  let i = bytes[0] === 0x3c && bytes[1] === 0x7e ? 2 : 0;
  for (; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte === 0x7e) break;
    if (byte <= 32) continue;
    if (byte === 0x7a && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(byte - 33);
    if (group.length === 5) {
      out.push(...valueOf(group));
      group = [];
    }
  }
  // A last group of n characters gives n - 1 bytes; it is padded with the highest digit first.
  if (group.length > 1) {
    const given = group.length;
    while (group.length < 5) group.push(84);
    out.push(...valueOf(group).slice(0, given - 1));
  }
  return Buffer.from(out);
}

/**
 * RunLengthDecode: a length byte below 128 is followed by that many bytes plus one to copy; above 128, by one
 * byte to repeat 257 minus the length times; 128 ends the data.
 * @param {Buffer} bytes
 * @returns {Buffer}
 */
function runLength(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length;) {
    const length = bytes[i];
    i += 1;
    if (length === 128) break;
    if (length < 128) {
      for (let k = 0; k <= length; k += 1) out.push(bytes[i + k]);
      i += length + 1;
    } else {
      for (let k = 0; k < 257 - length; k += 1) out.push(bytes[i]);
      i += 1;
    }
  }
  return Buffer.from(out);
}

/**
 * LZWDecode: codes of 9 to 12 bits, each a byte or an entry of a table that grows by one entry per code. 256
 * clears the table and 257 ends the data.
 * @param {Buffer} bytes
 * @param {number} earlyChange  1 when the code grows one entry early, as most writers do; 0 otherwise.
 * @returns {Buffer}
 */
function lzw(bytes, earlyChange) {
  const out = [];
  let table = [];
  let codeBits = 9;
  let held = 0;
  let heldBits = 0;
  let previous = null;
  const reset = () => {
    table = [];
    for (let i = 0; i < 256; i += 1) table.push([i]);
    table.push(null, null);
    codeBits = 9;
    previous = null;
  };
  reset();
  for (let i = 0; i < bytes.length;) {
    while (heldBits < codeBits && i < bytes.length) {
      held = (held << 8) | bytes[i];
      i += 1;
      heldBits += 8;
    }
    if (heldBits < codeBits) break;
    const code = (held >> (heldBits - codeBits)) & ((1 << codeBits) - 1);
    heldBits -= codeBits;
    held &= (1 << heldBits) - 1;
    if (code === 256) {
      reset();
      continue;
    }
    if (code === 257) break;
    // A code one past the table is the previous entry plus its own first byte.
    const entry = code < table.length ? table[code] : previous.concat(previous[0]);
    for (const value of entry) out.push(value);
    if (previous) table.push(previous.concat(entry[0]));
    previous = entry;
    const size = table.length + earlyChange;
    if (size >= 2048) codeBits = 12;
    else if (size >= 1024) codeBits = 11;
    else if (size >= 512) codeBits = 10;
    else codeBits = 9;
  }
  return Buffer.from(out);
}
