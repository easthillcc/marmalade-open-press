// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The colour spaces of PDF (ISO 32000-1, 8.6), each reduced to one question: which four inks do these components give?
// Nothing is converted through a profile here. The PDF that convert wrote is already in the inks of the press, so
// a colour that is not grey or CMYK underneath is refused.

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFRawStream, PDFString } from 'pdf-lib';
import { name } from '../pdf.js';
import { makeFunction } from './pdffn.js';
import { decodeStream } from './pdfutil.js';

/**
 * What the reader of a page gives to the parts that read its colours and images.
 * @typedef {{context: import('pdf-lib').PDFContext, fail: (feature: string) => never}} Environment
 *   fail refuses the page, naming what is not supported.
 */

/**
 * A colour space, ready to use.
 * @typedef {object} ColourSpace
 * @property {'gray' | 'rgb' | 'cmyk' | 'indexed' | 'tint' | 'pattern'} kind  tint is Separation or DeviceN.
 * @property {number} components  How many numbers make one colour.
 * @property {(values: number[]) => number[]} toCmyk  The four inks, 0 to 255, not rounded.
 * @property {(bitsPerComponent: number) => number[]} defaultDecode  The Decode array an image in this space has when it gives none.
 */

const textOf = (object) => (object instanceof PDFName ? object.decodeText() : undefined);
const clampToUnit = (value) => (value < 0 ? 0 : value > 1 ? 1 : value);

/** The Default colour space that would replace each device space, were one named (8.6.5.6). */
const DEFAULT_SPACE = { gray: 'DefaultGray', rgb: 'DefaultRGB', cmyk: 'DefaultCMYK' };

/**
 * Grey goes to the black plate alone: that is what a print file means by DeviceGray.
 * @param {number[]} values  One number, 0 for black to 1 for white.
 * @returns {number[]}
 */
const grayToCmyk = (values) => [0, 0, 0, (1 - clampToUnit(values[0])) * 255];

/**
 * @param {number[]} values  Four inks, 0 to 1.
 * @returns {number[]}
 */
const cmykToCmyk = (values) => [clampToUnit(values[0]) * 255, clampToUnit(values[1]) * 255, clampToUnit(values[2]) * 255, clampToUnit(values[3]) * 255];

/**
 * Reads a colour space.
 * @param {import('pdf-lib').PDFObject} spec  The space as the PDF gives it: a name, or an array.
 * @param {PDFDict | undefined} resources  Where a name that is not a device space is looked up.
 * @param {Environment} environment
 * @param {number} [depth]  How many spaces this one is inside of.
 * @returns {ColourSpace}
 */
export function resolveColourSpace(spec, resources, environment, depth = 0) {
  if (depth > 8) environment.fail('colour space nested too deep');
  const { context } = environment;

  /** A device space, or what stands for one. A Default space would change its meaning, so it is refused. */
  const device = (kind, checkDefault) => {
    if (checkDefault) {
      const named = resources?.lookup(name('ColorSpace'));
      if (named instanceof PDFDict && named.lookup(name(DEFAULT_SPACE[kind]))) environment.fail(`${DEFAULT_SPACE[kind]} colour space`);
    }
    const components = { gray: 1, rgb: 3, cmyk: 4 }[kind];
    let toCmyk = cmykToCmyk;
    if (kind === 'gray') toCmyk = grayToCmyk;
    else if (kind === 'rgb') toCmyk = () => environment.fail('RGB colour (Open Press converts every colour to CMYK; this file still holds RGB)');
    return { kind, components, toCmyk, defaultDecode: () => Array.from({ length: components }, () => [0, 1]).flat() };
  };
  const pattern = () => ({ kind: 'pattern', components: 0, toCmyk: () => [0, 0, 0, 0], defaultDecode: () => [] });

  if (spec instanceof PDFName) {
    const spaceName = spec.decodeText();
    if (spaceName === 'DeviceGray' || spaceName === 'G') return device('gray', true);
    if (spaceName === 'DeviceRGB' || spaceName === 'RGB') return device('rgb', true);
    if (spaceName === 'DeviceCMYK' || spaceName === 'CMYK') return device('cmyk', true);
    if (spaceName === 'Pattern') return pattern();
    const named = resources?.lookup(name('ColorSpace'));
    const found = named instanceof PDFDict ? named.lookup(name(spaceName)) : undefined;
    if (!found) environment.fail(`colour space /${spaceName} missing from the resources`);
    return resolveColourSpace(found, resources, environment, depth + 1);
  }

  if (spec instanceof PDFArray) {
    const parts = spec.asArray().map((item) => context.lookup(item));
    const family = textOf(parts[0]);
    if (family === 'ICCBased') {
      const profile = parts[1];
      if (!(profile instanceof PDFRawStream)) environment.fail('ICCBased colour space without a stream');
      // The profile is not applied: its numbers are taken as the grey or the inks of the press, which is what convert wrote.
      const count = profile.dict.lookup(name('N')).asNumber();
      if (count === 1) return device('gray', false);
      return device(count === 3 ? 'rgb' : 'cmyk', false);
    }
    if (family === 'CalGray') return device('gray', false);
    if (family === 'CalRGB') return device('rgb', false);
    if (['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'G', 'RGB', 'CMYK'].includes(family)) return resolveColourSpace(parts[0], resources, environment, depth + 1);
    if (family === 'Pattern') {
      // The space under an uncoloured pattern is read so that one that is not supported is refused here.
      if (parts[1]) resolveColourSpace(parts[1], resources, environment, depth + 1);
      return pattern();
    }
    if (family === 'Indexed' || family === 'I') {
      const base = resolveColourSpace(parts[1], resources, environment, depth + 1);
      const highest = parts[2].asNumber();
      const lookup = parts[3];
      let bytes = null;
      if (lookup instanceof PDFRawStream) bytes = decodeStream(lookup).bytes;
      else if (lookup instanceof PDFString || lookup instanceof PDFHexString) bytes = Buffer.from(lookup.asBytes());
      if (!bytes) environment.fail('Indexed colour space with an unreadable lookup table');
      const table = [];
      const baseDecode = base.defaultDecode(8);
      for (let index = 0; index <= highest; index += 1) {
        const values = [];
        for (let c = 0; c < base.components; c += 1) {
          values.push(baseDecode[2 * c] + ((bytes[index * base.components + c] ?? 0) / 255) * (baseDecode[2 * c + 1] - baseDecode[2 * c]));
        }
        table.push(base.toCmyk(values));
      }
      return {
        kind: 'indexed',
        components: 1,
        toCmyk: (values) => table[Math.min(highest, Math.max(0, Math.round(values[0])))],
        defaultDecode: (bitsPerComponent) => [0, 2 ** bitsPerComponent - 1],
      };
    }
    if (family === 'Separation' || family === 'DeviceN') {
      const colorants = family === 'Separation' ? [textOf(parts[1])] : parts[1].asArray().map((item) => textOf(context.lookup(item)));
      if (colorants.every((colorant) => colorant === 'None')) environment.fail(`${family} with colorant /None`);
      // A tint is drawn as its alternate space says: this tool writes no spot plate.
      const alternate = resolveColourSpace(parts[2], resources, environment, depth + 1);
      let tintTransform;
      try {
        tintTransform = makeFunction(parts[3]);
      } catch (error) {
        environment.fail(`${family} tint transform: ${error.feature ?? error.message}`);
      }
      const components = colorants.length;
      const known = new Map();
      return {
        kind: 'tint',
        components,
        toCmyk: (values) => {
          const key = values.join(',');
          let inks = known.get(key);
          if (!inks) {
            inks = alternate.toCmyk(tintTransform(values));
            known.set(key, inks);
          }
          return inks;
        },
        defaultDecode: () => Array.from({ length: components }, () => [0, 1]).flat(),
      };
    }
    if (family === 'Lab') environment.fail('Lab colour space');
    environment.fail(`colour space ${family}`);
  }
  return environment.fail('colour space that is neither a name nor an array');
}
