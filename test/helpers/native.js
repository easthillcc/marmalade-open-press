// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { createHook } from 'node:async_hooks';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFStream, degrees } from 'pdf-lib';
import sharp from 'sharp';
import { asPdf16, dressAsPdfX4 } from '../../src/pdfx.js';
import { openProfile } from '../../src/profile.js';

const n = (text) => PDFName.of(text);

/** The stand-in profile, which every fixture here is dressed with. */
export const profile = await openProfile();

/**
 * A Type 3 font with one glyph, the letter a, drawn as an upright bar 0.5 em wide and 0.7 em high. The native
 * engine draws Type 3 fonts, and a test needs no font file for one.
 * @param {import('pdf-lib').PDFContext} context
 * @returns {import('pdf-lib').PDFRef}
 */
export function barFont(context) {
  const glyph = context.register(context.flateStream('600 0 0 0 500 700 d1 0 0 500 700 re f'));
  return context.register(context.obj({
    Type: 'Font',
    Subtype: 'Type3',
    FontBBox: [0, 0, 1000, 1000],
    FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: { a: glyph },
    Encoding: { Type: 'Encoding', Differences: [97, n('a')] },
    FirstChar: 97,
    LastChar: 97,
    Widths: [600],
    Resources: {},
  }));
}

/**
 * A PDF/X-4 as convert writes one, made by hand. Each page is 2 inches by 1 inch unless it gives a size, with
 * the content and the resources given. The font /F1 is barFont, unless the resources of a page give their own fonts.
 * @param {{content: string, resources?: object, size?: [number, number], rotate?: number}[] | ((doc: PDFDocument) => Promise<object[]> | object[])} pages
 *   The pages, or a function that makes them, for pages that name an object of the document.
 * @returns {Promise<Uint8Array>}
 */
export async function x4Of(pages) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle('Fixture');
  doc.setCreator('A test');
  const font = barFont(doc.context);
  for (const { content, resources = {}, size = [144, 72], rotate = 0 } of typeof pages === 'function' ? await pages(doc) : pages) {
    const page = doc.addPage(size);
    if (rotate !== 0) page.setRotation(degrees(rotate));
    page.node.set(n('Resources'), doc.context.obj({ Font: { F1: font }, ...resources }));
    page.node.set(n('Contents'), doc.context.register(doc.context.flateStream(content)));
  }
  dressAsPdfX4(doc, { profile, bleed: 3 });
  return asPdf16(await doc.save());
}

/** A half-black square on the left and the letter a at 80, 30. No transparency. */
export const OPAQUE = '0 0 0 0.5 k 0 0 72 72 re f BT /F1 10 Tf 80 30 Td (a) Tj ET';

/** The same, under a half-opaque magenta veil over the whole page. */
export const VEILED = { content: `${OPAQUE} /G0 gs 0 1 0 0 k 0 0 144 72 re f`, resources: { ExtGState: { G0: { ca: 0.5 } } } };

/** Two pages: the first without transparency, the second with. */
export const twoPages = () => x4Of([{ content: OPAQUE }, VEILED]);

/**
 * @param {Uint8Array} tiff  A CMYK TIFF.
 * @returns {Promise<{data: Buffer, width: number, height: number, inksAt: (x: number, y: number) => number[]}>} Its pixels, four inks each, 0 to 255.
 */
export async function cmykPixels(tiff) {
  const { data, info } = await sharp(tiff).pipelineColourspace('cmyk').toColourspace('cmyk').raw().toBuffer({ resolveWithObject: true });
  const inksAt = (x, y) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  return { data, width: info.width, height: info.height, inksAt };
}

/**
 * Counts the child processes started while a function runs. Node makes one PROCESSWRAP resource for each.
 * @param {() => Promise<void>} work
 * @returns {Promise<number>}
 */
export async function childProcessesDuring(work) {
  let count = 0;
  const hook = createHook({ init(id, type) { if (type === 'PROCESSWRAP') count += 1; } });
  hook.enable();
  try {
    await work();
  } finally {
    hook.disable();
  }
  return count;
}

/** Keys that PDF 1.3 does not know, wherever they stand: transparency, optional content, structure, metadata. */
const NEWER_KEYS = ['Group', 'SMask', 'SMaskInData', 'CA', 'ca', 'BM', 'AIS', 'TK', 'OC', 'OCProperties', 'Metadata', 'StructTreeRoot', 'MarkInfo', 'Lang', 'UserUnit', 'Extensions', 'PieceInfo', 'AF'];

/** Filters newer than PDF 1.3. */
const NEWER_FILTERS = ['JBIG2Decode', 'JPXDecode', 'Crypt'];

/**
 * Lists what in a PDF is newer than PDF 1.3: the header, an object stream or a cross-reference stream, a
 * cross-reference that is not a classic table, and, in every object reachable or not, a key or a filter that came
 * with a later version, an image of 16 bits per component, an OpenType font file.
 * @param {Uint8Array} bytes
 * @returns {Promise<string[]>} One line for each kind of thing found; none for a PDF 1.3.
 */
export async function newerThanPdf13(bytes) {
  const found = new Set();
  const raw = Buffer.from(bytes).toString('latin1');
  if (!raw.startsWith('%PDF-1.3')) found.add(`header ${raw.slice(0, 8)}`);
  if (/\/Type\s*\/ObjStm/.test(raw)) found.add('object stream');
  if (/\/Type\s*\/XRef/.test(raw)) found.add('cross-reference stream');
  const start = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(raw)?.[1]);
  if (raw.slice(start, start + 4) !== 'xref') found.add('startxref does not point to a classic table');

  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const { context } = doc;
  const textOf = (object) => (object instanceof PDFName ? object.decodeText() : undefined);
  const visit = (object) => {
    if (object instanceof PDFArray) {
      object.asArray().forEach(visit);
      return;
    }
    const dict = object instanceof PDFStream ? object.dict : object;
    if (!(dict instanceof PDFDict)) return;
    for (const [key, value] of dict.entries()) {
      const keyText = key.decodeText();
      // /CA and /ca are also the names of a field's appearance in a form, and /Lang is fine in a font descriptor; this tool writes neither.
      if (NEWER_KEYS.includes(keyText)) found.add(`key /${keyText}`);
      if (!(value instanceof PDFRef)) visit(value);
    }
    const filter = dict.lookup(n('Filter'));
    for (const each of filter instanceof PDFArray ? filter.asArray().map((item) => context.lookup(item)) : [filter]) {
      if (NEWER_FILTERS.includes(textOf(each))) found.add(`filter ${textOf(each)}`);
    }
    const bits = dict.lookup(n('BitsPerComponent'));
    if (bits instanceof PDFNumber && bits.asNumber() === 16) found.add('16 bits per component');
    if (object instanceof PDFStream && textOf(dict.lookup(n('Subtype'))) === 'OpenType') found.add('OpenType font file');
  };
  for (const [, object] of context.enumerateIndirectObjects()) visit(object);
  return [...found].sort();
}

/**
 * Reads the directory of a little-endian TIFF, which is how this tool writes one.
 * @param {Uint8Array} tiff
 * @returns {Map<number, number[] | string>} The values of each tag: numbers for the types SHORT, LONG and RATIONAL, text for ASCII. Other types are left out.
 */
export function tiffTags(tiff) {
  const file = Buffer.from(tiff);
  const tags = new Map();
  const directory = file.readUInt32LE(4);
  for (let index = 0; index < file.readUInt16LE(directory); index += 1) {
    const entry = directory + 2 + index * 12;
    const type = file.readUInt16LE(entry + 2);
    const count = file.readUInt32LE(entry + 4);
    const size = { 2: 1, 3: 2, 4: 4, 5: 8 }[type];
    if (size === undefined) continue;
    const at = size * count <= 4 ? entry + 8 : file.readUInt32LE(entry + 8);
    if (type === 2) tags.set(file.readUInt16LE(entry), file.toString('latin1', at, at + count - 1));
    else {
      const read = { 3: (k) => file.readUInt16LE(at + 2 * k), 4: (k) => file.readUInt32LE(at + 4 * k), 5: (k) => file.readUInt32LE(at + 8 * k) / file.readUInt32LE(at + 8 * k + 4) }[type];
      tags.set(file.readUInt16LE(entry), Array.from({ length: count }, (_, k) => read(k)));
    }
  }
  return tags;
}
