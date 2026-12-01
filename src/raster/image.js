// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Turns the images of a PDF (ISO 32000-1, 8.9), image XObjects and inline images alike, into four inks and an
// alpha per pixel, ready to be sampled.

import { PDFArray, PDFBool, PDFDict, PDFHexString, PDFNumber, PDFRawStream } from 'pdf-lib';
import { name } from '../pdf.js';
import { resolveColourSpace } from './colour.js';
import { decodeJpeg } from './jpeg.js';
import { decodeStream } from './pdfutil.js';

/**
 * How opaque each pixel of an image is, 0 to 255. Its size may differ from the image's.
 * @typedef {{width: number, height: number, data: Uint8Array}} Alpha
 */

/**
 * An image ready to be sampled. A stencil has no ink of its own: it is painted with the fill colour where its alpha says.
 * @typedef {{width: number, height: number, ink: Uint8Array | null, alpha: Alpha | null, stencil: boolean}} DecodedImage
 *   ink holds four inks per pixel, 0 to 255, rows from the top.
 */

const numberOf = (object, fallback) => (object instanceof PDFNumber ? object.asNumber() : fallback);
const numbersOf = (context, array) => (array instanceof PDFArray ? array.asArray().map((item) => context.lookup(item).asNumber()) : undefined);
const isTrue = (object) => object === PDFBool.True;
const isJpeg = (filter) => filter.name === 'DCTDecode' || filter.name === 'DCT';
const clampToByte = (value) => Math.round(Math.min(255, Math.max(0, value)));

/**
 * Reads the samples of an image out of its bytes.
 * @param {Uint8Array} bytes
 * @param {number} width
 * @param {number} height
 * @param {number} components
 * @param {number} bitsPerComponent  1, 2, 4, 8 or 16.
 * @param {(feature: string) => never} fail
 * @returns {Uint8Array | Uint16Array} One whole number per sample. The bytes themselves when they are 8 bit and all there.
 */
function unpackSamples(bytes, width, height, components, bitsPerComponent, fail) {
  const total = width * height * components;
  if (bitsPerComponent === 8) {
    if (bytes.length >= total) return bytes;
    const padded = new Uint8Array(total);
    padded.set(bytes);
    return padded;
  }
  if (bitsPerComponent === 16) {
    const samples = new Uint16Array(total);
    for (let i = 0; i < total && 2 * i + 1 < bytes.length; i += 1) samples[i] = (bytes[2 * i] << 8) | bytes[2 * i + 1];
    return samples;
  }
  if (bitsPerComponent !== 1 && bitsPerComponent !== 2 && bitsPerComponent !== 4) fail(`image with ${bitsPerComponent} bits per component`);
  const samples = new Uint8Array(total);
  // Each row starts on a whole byte.
  const rowBytes = (width * components * bitsPerComponent + 7) >> 3;
  const highest = (1 << bitsPerComponent) - 1;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    for (let i = 0; i < width * components; i += 1) {
      const bit = i * bitsPerComponent;
      const byte = bytes[rowStart + (bit >> 3)] ?? 0;
      samples[y * width * components + i] = (byte >> (8 - bitsPerComponent - (bit & 7))) & highest;
    }
  }
  return samples;
}

/**
 * The alpha of a stencil mask: one bit per pixel that says where to paint (8.9.6.2).
 * @param {import('./colour.js').Environment} environment
 * @param {PDFRawStream} stream
 * @returns {Alpha}
 */
function stencilAlpha(environment, stream) {
  const { dict } = stream;
  const width = numberOf(dict.lookup(name('Width')));
  const height = numberOf(dict.lookup(name('Height')));
  const bitsPerComponent = numberOf(dict.lookup(name('BitsPerComponent')), 1);
  if (bitsPerComponent !== 1) environment.fail(`ImageMask with ${bitsPerComponent} bits per component`);
  const { bytes, remaining } = decodeStream(stream);
  if (remaining.length) environment.fail(`ImageMask with filter ${remaining[0].name}`);
  const decode = numbersOf(environment.context, dict.lookup(name('Decode'))) ?? [0, 1];
  const samples = unpackSamples(bytes, width, height, 1, 1, environment.fail);
  // Without a Decode array, or with [0 1], a 0 bit is painted.
  const painted = decode[0] === 0 ? 0 : 1;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = samples[i] === painted ? 255 : 0;
  return { width, height, data };
}

/**
 * The alpha of a soft mask: a grey image, white where the image is opaque (11.6.5.3).
 * @param {import('./colour.js').Environment} environment
 * @param {PDFRawStream} mask
 * @returns {Alpha}
 */
function softMaskAlpha(environment, mask) {
  const { dict } = mask;
  const width = numberOf(dict.lookup(name('Width')));
  const height = numberOf(dict.lookup(name('Height')));
  let bitsPerComponent = numberOf(dict.lookup(name('BitsPerComponent')), 8);
  const { bytes, remaining } = decodeStream(mask);
  let samples;
  if (remaining.length) {
    if (remaining.length > 1 || !isJpeg(remaining[0])) environment.fail(`SMask filter ${remaining.map((filter) => filter.name).join('+')}`);
    const jpeg = decodeJpeg(bytes);
    samples = jpeg.data;
    bitsPerComponent = 8;
    if (jpeg.components !== 1) environment.fail('SMask JPEG that is not gray');
  } else {
    samples = unpackSamples(bytes, width, height, 1, bitsPerComponent, environment.fail);
  }
  const decode = numbersOf(environment.context, dict.lookup(name('Decode'))) ?? [0, 1];
  const highest = 2 ** bitsPerComponent - 1;
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) {
    const value = decode[0] + (samples[i] / highest) * (decode[1] - decode[0]);
    data[i] = Math.round(255 * Math.min(1, Math.max(0, value)));
  }
  return { width, height, data };
}

/**
 * Decodes an image: its samples to four inks through its colour space, and its mask, when it has one, to an alpha.
 * @param {import('./colour.js').Environment} environment
 * @param {PDFRawStream} stream  An image XObject, or an inline image made into a stream by inlineImageStream.
 * @param {PDFDict | undefined} resources  Where the colour space is looked up when it is a name.
 * @returns {DecodedImage}
 */
export function decodeImage(environment, stream, resources) {
  const { dict } = stream;
  const { context } = environment;
  const width = numberOf(dict.lookup(name('Width')));
  const height = numberOf(dict.lookup(name('Height')));
  if (!(width > 0 && height > 0)) environment.fail('image without a size');
  if (isTrue(dict.lookup(name('ImageMask')))) return { width, height, ink: null, alpha: stencilAlpha(environment, stream), stencil: true };
  if (dict.lookup(name('SMaskInData'))?.asNumber?.()) environment.fail('SMaskInData');
  let bitsPerComponent = numberOf(dict.lookup(name('BitsPerComponent')), 8);
  const { bytes, remaining } = decodeStream(stream);
  const spaceSpec = dict.get(name('ColorSpace'));
  if (!spaceSpec) environment.fail('image without a colour space');
  const space = resolveColourSpace(spaceSpec, resources, environment);
  if (space.kind === 'pattern') environment.fail('image in a Pattern colour space');
  const { components } = space;

  let samples;
  if (remaining.length) {
    if (remaining.length > 1) environment.fail(`image with the filters ${remaining.map((filter) => filter.name).join('+')}`);
    if (!isJpeg(remaining[0])) environment.fail(`image filter ${remaining[0].name}`);
    const jpeg = decodeJpeg(bytes);
    if (jpeg.width !== width || jpeg.height !== height) environment.fail('JPEG whose size differs from its image dictionary');
    if (jpeg.components !== components) environment.fail(`JPEG with ${jpeg.components} components in a ${space.kind} colour space`);
    samples = jpeg.data;
    bitsPerComponent = 8;
  } else {
    samples = unpackSamples(bytes, width, height, components, bitsPerComponent, environment.fail);
  }

  const pixels = width * height;
  const highest = 2 ** bitsPerComponent - 1;
  const givenDecode = numbersOf(context, dict.lookup(name('Decode')));
  const decode = givenDecode ?? space.defaultDecode(bitsPerComponent);
  if (givenDecode && givenDecode.length !== 2 * components) environment.fail('image Decode array of the wrong length');
  const plainDecode = !givenDecode || decode.every((value, i) => value === space.defaultDecode(bitsPerComponent)[i]);
  // A 16 bit sample is used by its high byte.
  const shift = bitsPerComponent === 16 ? 8 : 0;
  let ink;
  if (space.kind === 'cmyk' && bitsPerComponent === 8 && plainDecode) {
    // The samples are the inks already.
    ink = samples instanceof Uint8Array ? samples : Uint8Array.from(samples);
  } else if (space.kind === 'cmyk') {
    // One table per ink, from a sample of 0 to 255 to its ink through the Decode array.
    const tables = [0, 1, 2, 3].map((c) => {
      const table = new Uint8Array(256);
      for (let i = 0; i < 256; i += 1) {
        const value = decode[2 * c] + ((i / 255) * (decode[2 * c + 1] - decode[2 * c]));
        table[i] = Math.round(255 * Math.min(1, Math.max(0, value)));
      }
      return table;
    });
    ink = new Uint8Array(pixels * 4);
    for (let i = 0; i < pixels; i += 1) {
      for (let c = 0; c < 4; c += 1) {
        const sample = samples[i * 4 + c];
        let level = Math.round((sample / highest) * 255);
        if (bitsPerComponent === 16) level = sample >> 8;
        else if (bitsPerComponent === 8) level = sample;
        ink[i * 4 + c] = tables[c][level];
      }
    }
  } else if (components === 1) {
    // One table from each value a sample can take to its four inks.
    const size = 2 ** Math.min(bitsPerComponent, 8);
    const table = new Uint8Array(size * 4);
    for (let i = 0; i < size; i += 1) {
      const value = decode[0] + (i / (size - 1)) * (decode[1] - decode[0]);
      table.set(space.toCmyk([value]).map(clampToByte), i * 4);
    }
    ink = new Uint8Array(pixels * 4);
    for (let i = 0; i < pixels; i += 1) {
      const sample = samples[i] >> shift;
      ink[i * 4] = table[sample * 4];
      ink[i * 4 + 1] = table[sample * 4 + 1];
      ink[i * 4 + 2] = table[sample * 4 + 2];
      ink[i * 4 + 3] = table[sample * 4 + 3];
    }
  } else {
    // Several components, such as DeviceN: each colour is converted once and then remembered.
    ink = new Uint8Array(pixels * 4);
    const known = new Map();
    const values = new Array(components);
    for (let i = 0; i < pixels; i += 1) {
      let key = 0;
      for (let c = 0; c < components; c += 1) {
        const sample = samples[i * components + c] >> shift;
        key = components <= 4 ? key * 256 + sample : `${key},${sample}`;
      }
      let inks = known.get(key);
      if (!inks) {
        for (let c = 0; c < components; c += 1) values[c] = decode[2 * c] + (samples[i * components + c] / highest) * (decode[2 * c + 1] - decode[2 * c]);
        inks = space.toCmyk(values).map(clampToByte);
        known.set(key, inks);
      }
      ink.set(inks, i * 4);
    }
  }

  // A soft mask wins over a colour key or a stencil mask (8.9.5).
  let alpha = null;
  const softMask = dict.lookup(name('SMask'));
  const mask = dict.lookup(name('Mask'));
  if (softMask instanceof PDFRawStream) {
    alpha = softMaskAlpha(environment, softMask);
    const matte = numbersOf(context, softMask.dict.lookup(name('Matte')));
    if (matte) {
      // The image was stored already mixed with the matte colour; the mixing is undone (11.6.5.3).
      if (alpha.width !== width || alpha.height !== height) environment.fail('SMask with a Matte and a size that differs from the image');
      const matteInk = space.toCmyk(matte);
      if (ink === samples) ink = Uint8Array.from(ink);
      for (let i = 0; i < pixels; i += 1) {
        const opacity = alpha.data[i] / 255;
        if (opacity > 0) {
          for (let c = 0; c < 4; c += 1) ink[i * 4 + c] = Math.min(255, Math.max(0, Math.round(matteInk[c] + (ink[i * 4 + c] - matteInk[c]) / opacity)));
        }
      }
    }
  } else if (mask instanceof PDFArray) {
    // A colour key: a pixel whose every sample is inside its range is not painted.
    const ranges = numbersOf(context, mask);
    if (ranges.length !== 2 * components) environment.fail('colour key mask of the wrong length');
    const data = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i += 1) {
      let inside = true;
      for (let c = 0; c < components && inside; c += 1) {
        const sample = samples[i * components + c];
        if (sample < ranges[2 * c] || sample > ranges[2 * c + 1]) inside = false;
      }
      data[i] = inside ? 0 : 255;
    }
    alpha = { width, height, data };
  } else if (mask instanceof PDFRawStream) {
    alpha = stencilAlpha(environment, mask);
  }
  return { width, height, ink, alpha, stencil: false };
}

/** The short keys an inline image may use, and the full ones they stand for (8.9.7). */
const INLINE_KEYS = { BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', H: 'Height', IM: 'ImageMask', I: 'Interpolate', W: 'Width' };

/**
 * @param {import('pdf-lib').PDFContext} context
 * @param {import('./lexer.js').Operand | undefined} operand
 * @returns {import('pdf-lib').PDFObject} The operand as a pdf-lib object.
 */
function toPdfObject(context, operand) {
  if (operand === null || operand === undefined) return name('null');
  if (typeof operand === 'number') return PDFNumber.of(operand);
  if (typeof operand === 'boolean') return operand ? PDFBool.True : PDFBool.False;
  if (Buffer.isBuffer(operand)) return PDFHexString.of(operand.toString('hex'));
  if (Array.isArray(operand)) {
    const array = PDFArray.withContext(context);
    for (const item of operand) array.push(toPdfObject(context, item));
    return array;
  }
  if (operand.name !== undefined) return name(operand.name);
  if (operand.dict) return toPdfDict(context, operand.dict);
  return name('null');
}

/**
 * @param {import('pdf-lib').PDFContext} context
 * @param {Record<string, import('./lexer.js').Operand>} entries
 * @returns {PDFDict} A dictionary with the full key names.
 */
function toPdfDict(context, entries) {
  const dict = PDFDict.withContext(context);
  for (const [key, value] of Object.entries(entries)) dict.set(name(INLINE_KEYS[key] ?? key), toPdfObject(context, value));
  return dict;
}

/**
 * Makes an inline image into a stream like an image XObject, so that decodeImage reads both the same way.
 * @param {import('pdf-lib').PDFContext} context
 * @param {Record<string, import('./lexer.js').Operand>} entries  The dictionary of the inline image, as the lexer read it.
 * @param {Buffer} data  Its bytes.
 * @returns {PDFRawStream}
 */
export function inlineImageStream(context, entries, data) {
  return PDFRawStream.of(toPdfDict(context, entries), data);
}
