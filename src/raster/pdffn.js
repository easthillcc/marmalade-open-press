// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// PDF functions (ISO 32000-1, 7.10): sampled (type 0), exponential (type 2), stitching (type 3) and PostScript
// calculator (type 4). They give the colours of gradients, tints and soft masks.

import { PDFArray, PDFRawStream } from 'pdf-lib';
import { parse, run, words } from '../calculator.js';
import { name } from '../pdf.js';
import { RasterError } from './error.js';
import { decodeStream } from './pdfutil.js';

/**
 * A PDF function as a JavaScript one: numbers in, numbers out.
 * @typedef {(inputs: number[]) => number[]} PdfFunction
 */

/**
 * @param {import('pdf-lib').PDFObject | undefined} array
 * @returns {number[] | undefined} The numbers of a PDF array; undefined when it is not an array.
 */
const numbersOf = (array) => (array instanceof PDFArray ? array.asArray().map((item) => array.context.lookup(item).asNumber()) : undefined);

/**
 * @param {import('pdf-lib').PDFDict | PDFRawStream} object  The function: a dictionary, or a stream for types 0 and 4.
 * @returns {PdfFunction}
 */
export function makeFunction(object) {
  const dict = object instanceof PDFRawStream ? object.dict : object;
  const type = dict.lookup(name('FunctionType')).asNumber();
  const domain = numbersOf(dict.lookup(name('Domain')));
  const range = numbersOf(dict.lookup(name('Range')));
  const clampInput = (value) => Math.min(domain[1], Math.max(domain[0], value));
  const clampOutputs = (values) => (range ? values.map((value, i) => Math.min(range[2 * i + 1], Math.max(range[2 * i], value))) : values);

  if (type === 2) {
    const c0 = numbersOf(dict.lookup(name('C0'))) ?? [0];
    const c1 = numbersOf(dict.lookup(name('C1'))) ?? [1];
    const exponent = dict.lookup(name('N')).asNumber();
    return (inputs) => {
      const x = clampInput(inputs[0]);
      const power = exponent === 1 ? x : x ** exponent;
      return clampOutputs(c0.map((start, i) => start + power * (c1[i] - start)));
    };
  }

  if (type === 3) {
    const functions = dict.lookup(name('Functions')).asArray().map((item) => makeFunction(dict.context.lookup(item)));
    const bounds = numbersOf(dict.lookup(name('Bounds'))) ?? [];
    const encode = numbersOf(dict.lookup(name('Encode')));
    return (inputs) => {
      const x = clampInput(inputs[0]);
      let piece = 0;
      while (piece < bounds.length && x >= bounds[piece]) piece += 1;
      const low = piece === 0 ? domain[0] : bounds[piece - 1];
      const high = piece === bounds.length ? domain[1] : bounds[piece];
      const encodeLow = encode[2 * piece];
      const encodeHigh = encode[2 * piece + 1];
      const encoded = high === low ? encodeLow : encodeLow + ((x - low) * (encodeHigh - encodeLow)) / (high - low);
      return clampOutputs(functions[piece]([encoded]));
    };
  }

  if (type === 4) {
    const program = parse(words(decodeStream(object).bytes.toString('latin1')));
    const clampInputs = (inputs) => inputs.map((value, i) => Math.min(domain[2 * i + 1], Math.max(domain[2 * i], value)));
    return (inputs) => clampOutputs(run(program, clampInputs(inputs)));
  }

  if (type === 0) {
    if (domain.length !== 2) throw new RasterError('sampled function with more than one input');
    const size = numbersOf(dict.lookup(name('Size')));
    const bitsPerSample = dict.lookup(name('BitsPerSample')).asNumber();
    const outputs = range.length / 2;
    const encode = numbersOf(dict.lookup(name('Encode'))) ?? [0, size[0] - 1];
    const decode = numbersOf(dict.lookup(name('Decode'))) ?? range;
    const { bytes } = decodeStream(object);
    const highest = 2 ** bitsPerSample - 1;
    /** The outputs stored at one place of the table, as the whole numbers the stream holds. */
    const sampleAt = (index) => Array.from({ length: outputs }, (_, output) => {
      const bit = (index * outputs + output) * bitsPerSample;
      if (bitsPerSample < 8) return (bytes[bit >> 3] >> (8 - bitsPerSample - (bit & 7))) & highest;
      let value = 0;
      for (let b = 0; b < bitsPerSample; b += 8) value = value * 256 + bytes[(bit + b) >> 3];
      return value;
    });
    return (inputs) => {
      const x = clampInput(inputs[0]);
      let place = encode[0] + ((x - domain[0]) * (encode[1] - encode[0])) / (domain[1] - domain[0]);
      place = Math.min(size[0] - 1, Math.max(0, place));
      const before = Math.floor(place);
      const after = Math.min(size[0] - 1, before + 1);
      const share = place - before;
      const first = sampleAt(before);
      const second = sampleAt(after);
      // Between two places of the table the value is on the straight line from one to the other.
      return clampOutputs(first.map((value, i) => decode[2 * i] + ((value + share * (second[i] - value)) / highest) * (decode[2 * i + 1] - decode[2 * i])));
    };
  }

  throw new RasterError(`function of type ${type}`);
}
