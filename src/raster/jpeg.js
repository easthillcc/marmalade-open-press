// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// A decoder for baseline JPEG (sequential, Huffman coded, 8 bits), written from ITU-T T.81. One, three or four
// components. A progressive JPEG is refused.

import { RasterError } from './error.js';

/** The order in which the 64 coefficients of a block are stored: zigzag, from the lowest frequency to the highest. */
const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

/** The cosines of the inverse transform: COSINES[x * 8 + u] is the weight of frequency u at place x. */
const COSINES = new Float64Array(64);
for (let x = 0; x < 8; x += 1) {
  for (let u = 0; u < 8; u += 1) COSINES[x * 8 + u] = ((u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
}

const clampToByte = (value) => (value < 0 ? 0 : value > 255 ? 255 : Math.round(value));

/**
 * One colour component of the picture.
 * @typedef {object} Component
 * @property {number} id
 * @property {number} horizontal  Its sampling factor across: how many of its blocks one unit of the picture holds.
 * @property {number} vertical    The same, down.
 * @property {number} quantisation  Which quantisation table it uses.
 * @property {number} [dcTable]  Which Huffman tables its scan uses.
 * @property {number} [acTable]
 * @property {number} [planeWidth]  The size of its plane of samples, in whole blocks.
 * @property {number} [planeHeight]
 * @property {Uint8Array} [samples]
 * @property {number} [predictor]  The last DC value, which the next one is stored as a difference from.
 */

/**
 * @param {Uint8Array} counts  How many codes there are of each length, from 1 bit to 16.
 * @param {Uint8Array} symbols  The symbols, in the order of their codes.
 * @returns {Map<number, number>} The symbol of each code, keyed by the code and its length together.
 */
function huffmanTable(counts, symbols) {
  const table = new Map();
  let code = 0;
  let next = 0;
  for (let length = 1; length <= 16; length += 1) {
    for (let i = 0; i < counts[length - 1]; i += 1) {
      table.set((length << 16) | code, symbols[next]);
      code += 1;
      next += 1;
    }
    code <<= 1;
  }
  return table;
}

/**
 * Decodes a JPEG.
 * @param {Buffer} bytes  The file.
 * @returns {{width: number, height: number, components: number, data: Buffer}} The samples, the components of a
 *   pixel together. Three components come back as red, green, blue. Four come back as the file means them, with
 *   Adobe's inversion undone, so 255 is full ink.
 */
export function decodeJpeg(bytes) {
  let at = 2;
  const quantisation = [];
  const dcTables = [];
  const acTables = [];
  let frame = null;
  let restartInterval = 0;
  // The colour transform of Adobe's marker: -1 when the file has none.
  let adobeTransform = -1;
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = bytes[at + 1];
    at += 2;
    // Markers that stand alone, and a fill byte before a marker.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      if (marker === 0xff) at -= 1;
      continue;
    }
    const length = bytes.readUInt16BE(at);
    const segment = at + 2;
    const end = at + length;
    if (marker === 0xdb) {
      // Quantisation tables.
      let q = segment;
      while (q < end) {
        const wide = bytes[q] >> 4;
        const id = bytes[q] & 15;
        q += 1;
        const table = new Int32Array(64);
        for (let i = 0; i < 64; i += 1) {
          table[ZIGZAG[i]] = wide ? bytes.readUInt16BE(q) : bytes[q];
          q += wide ? 2 : 1;
        }
        quantisation[id] = table;
      }
    } else if (marker === 0xc4) {
      // Huffman tables.
      let q = segment;
      while (q < end) {
        const isAc = bytes[q] >> 4;
        const id = bytes[q] & 15;
        q += 1;
        const counts = bytes.subarray(q, q + 16);
        q += 16;
        const total = counts.reduce((sum, count) => sum + count, 0);
        (isAc ? acTables : dcTables)[id] = huffmanTable(counts, bytes.subarray(q, q + total));
        q += total;
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      // The frame: the size of the picture and its components.
      frame = { height: bytes.readUInt16BE(segment + 1), width: bytes.readUInt16BE(segment + 3), components: [] };
      const count = bytes[segment + 5];
      for (let i = 0; i < count; i += 1) {
        const q = segment + 6 + i * 3;
        frame.components.push({ id: bytes[q], horizontal: bytes[q + 1] >> 4, vertical: bytes[q + 1] & 15, quantisation: bytes[q + 2] });
      }
    } else if (marker === 0xc2) {
      throw new RasterError('progressive JPEG');
    } else if (marker === 0xdd) {
      restartInterval = bytes.readUInt16BE(segment);
    } else if (marker === 0xee) {
      if (bytes.toString('latin1', segment, segment + 5) === 'Adobe') adobeTransform = bytes[segment + 11];
    } else if (marker === 0xda) {
      // The scan: which components follow, and with which tables. The coded picture comes straight after.
      const count = bytes[segment];
      const scan = [];
      for (let i = 0; i < count; i += 1) {
        const id = bytes[segment + 1 + i * 2];
        const tables = bytes[segment + 2 + i * 2];
        const component = frame.components.find((candidate) => candidate.id === id);
        component.dcTable = tables >> 4;
        component.acTable = tables & 15;
        scan.push(component);
      }
      const sampling = decodeScan(bytes, end, frame, scan, { quantisation, dcTables, acTables, restartInterval });
      return assemble(sampling, frame, adobeTransform);
    }
    at = end;
  }
  throw new RasterError('JPEG without a scan');
}

/**
 * Decodes the coded picture into the plane of samples of each component.
 * @param {Buffer} bytes
 * @param {number} start  Where the coded picture starts.
 * @param {{width: number, height: number, components: Component[]}} frame
 * @param {Component[]} scan  The components of the scan, in its order.
 * @param {{quantisation: Int32Array[], dcTables: Map<number, number>[], acTables: Map<number, number>[], restartInterval: number}} tables
 * @returns {{maxHorizontal: number, maxVertical: number}} The largest sampling factors, which the planes are sized by.
 */
function decodeScan(bytes, start, frame, scan, { quantisation, dcTables, acTables, restartInterval }) {
  let at = start;
  const maxHorizontal = Math.max(...frame.components.map((component) => component.horizontal));
  const maxVertical = Math.max(...frame.components.map((component) => component.vertical));
  const unitsAcross = Math.ceil(frame.width / (8 * maxHorizontal));
  const unitsDown = Math.ceil(frame.height / (8 * maxVertical));
  for (const component of frame.components) {
    component.planeWidth = unitsAcross * component.horizontal * 8;
    component.planeHeight = unitsDown * component.vertical * 8;
    component.samples = new Uint8Array(component.planeWidth * component.planeHeight);
    component.predictor = 0;
  }

  let held = 0;
  let heldBits = 0;
  const readBit = () => {
    if (heldBits === 0) {
      let byte = bytes[at];
      at += 1;
      if (byte === 0xff) {
        // In the coded picture FF is followed by 00. Anything else is a marker: it is left in place, and zeros are read.
        if (bytes[at] === 0) at += 1;
        else {
          at -= 1;
          byte = 0;
        }
      }
      held = byte;
      heldBits = 8;
    }
    heldBits -= 1;
    return (held >> heldBits) & 1;
  };
  const readBits = (count) => {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = (value << 1) | readBit();
    return value;
  };
  const readSymbol = (table) => {
    let code = 0;
    for (let length = 1; length <= 16; length += 1) {
      code = (code << 1) | readBit();
      const symbol = table.get((length << 16) | code);
      if (symbol !== undefined) return symbol;
    }
    throw new RasterError('JPEG with a code that is not in its Huffman tables');
  };
  /** A value stored in `size` bits: the lower half of the codes stands for the negative numbers (T.81, F.2.2.1). */
  const signed = (value, size) => (size && value < 1 << (size - 1) ? value - (1 << size) + 1 : value);

  const block = new Float64Array(64);
  const rows = new Float64Array(64);
  let units = 0;
  for (let unitY = 0; unitY < unitsDown; unitY += 1) {
    for (let unitX = 0; unitX < unitsAcross; unitX += 1) {
      if (restartInterval && units > 0 && units % restartInterval === 0) {
        // A restart marker: the bits start on a byte again, and so do the DC differences.
        heldBits = 0;
        while (at < bytes.length && !(bytes[at] === 0xff && bytes[at + 1] >= 0xd0 && bytes[at + 1] <= 0xd7)) at += 1;
        at += 2;
        for (const component of frame.components) component.predictor = 0;
      }
      units += 1;
      for (const component of scan) {
        for (let blockY = 0; blockY < component.vertical; blockY += 1) {
          for (let blockX = 0; blockX < component.horizontal; blockX += 1) {
            block.fill(0);
            const dcSize = readSymbol(dcTables[component.dcTable]);
            component.predictor += signed(readBits(dcSize), dcSize);
            const table = quantisation[component.quantisation];
            block[0] = component.predictor * table[0];
            for (let k = 1; k < 64;) {
              const symbol = readSymbol(acTables[component.acTable]);
              const zeros = symbol >> 4;
              const size = symbol & 15;
              if (size === 0) {
                // 15 zeros and no value is a run of 16 zeros; any other is the end of the block.
                if (zeros === 15) {
                  k += 16;
                  continue;
                }
                break;
              }
              k += zeros;
              if (k > 63) break;
              block[ZIGZAG[k]] = signed(readBits(size), size) * table[ZIGZAG[k]];
              k += 1;
            }
            // The inverse cosine transform, along the rows and then down the columns.
            for (let y = 0; y < 8; y += 1) {
              for (let x = 0; x < 8; x += 1) {
                let sum = 0;
                for (let u = 0; u < 8; u += 1) sum += COSINES[x * 8 + u] * block[y * 8 + u];
                rows[y * 8 + x] = sum;
              }
            }
            const left = (unitX * component.horizontal + blockX) * 8;
            const top = (unitY * component.vertical + blockY) * 8;
            for (let x = 0; x < 8; x += 1) {
              for (let y = 0; y < 8; y += 1) {
                let sum = 0;
                for (let v = 0; v < 8; v += 1) sum += COSINES[y * 8 + v] * rows[v * 8 + x];
                const value = Math.round(sum + 128);
                component.samples[(top + y) * component.planeWidth + left + x] = value < 0 ? 0 : value > 255 ? 255 : value;
              }
            }
          }
        }
      }
    }
  }
  return { maxHorizontal, maxVertical };
}

/**
 * Puts the planes together, one pixel after the other. A component with fewer samples than the picture gives each
 * of its samples to the pixels it stands for. YCbCr becomes RGB (ITU-T T.871).
 * @param {{maxHorizontal: number, maxVertical: number}} sampling
 * @param {{width: number, height: number, components: Component[]}} frame
 * @param {number} adobeTransform  Adobe's colour transform: 2 for YCCK, 0 for plain CMYK, -1 without the marker.
 * @returns {{width: number, height: number, components: number, data: Buffer}}
 */
function assemble({ maxHorizontal, maxVertical }, frame, adobeTransform) {
  const { width, height, components } = frame;
  const count = components.length;
  const data = Buffer.alloc(width * height * count);
  const writeRgb = (values, at) => {
    const luma = values[0];
    const blue = values[1] - 128;
    const red = values[2] - 128;
    data[at] = clampToByte(luma + 1.402 * red);
    data[at + 1] = clampToByte(luma - 0.344136 * blue - 0.714136 * red);
    data[at + 2] = clampToByte(luma + 1.772 * blue);
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const values = components.map((component) => component.samples[Math.floor((y * component.vertical) / maxVertical) * component.planeWidth + Math.floor((x * component.horizontal) / maxHorizontal)]);
      const at = (y * width + x) * count;
      if (count === 3) {
        writeRgb(values, at);
      } else if (count === 4) {
        for (let i = 0; i < 4; i += 1) data[at + i] = values[i];
        if (adobeTransform === 2) writeRgb(values, at);
        // Adobe stores its four components inverted.
        if (adobeTransform >= 0) for (let i = 0; i < 4; i += 1) data[at + i] = 255 - data[at + i];
      } else {
        data[at] = values[0];
      }
    }
  }
  return { width, height, components: count, data };
}
