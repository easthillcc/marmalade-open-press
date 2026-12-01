// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The same job as flatten() in flatten.js, done by the native engine: a PDF/X-4 in, a PDF 1.3 without transparency out.
// A page that uses transparency becomes one CMYK image, drawn by the rasteriser. Every other page keeps its text and
// vectors as they are; what PDF 1.3 does not know is taken out of it. Written from the PDF specification (ISO 32000-1).

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream } from 'pdf-lib';
import { ERROR_CODES, OpenPressError } from './errors.js';
import { name, readStream } from './pdf.js';
import { asPdf13 } from './pdfx.js';
import { rasterisePageNative } from './rasterisenative.js';
import { dictOf, entriesOf, pageResources } from './resources.js';
import { transparencyIn } from './transparency.js';

/** Catalog keys that are newer than PDF 1.3, or that a PDF/X-1a or X-3 file has no use for. */
const CATALOG_KEYS = ['Version', 'Lang', 'MarkInfo', 'StructTreeRoot', 'OCProperties', 'Metadata', 'Extensions', 'Perms', 'AF', 'DSS', 'Collection', 'NeedsRendering', 'DPartRoot', 'ViewerPreferences'];

/** Page keys that are newer than PDF 1.3. UserUnit changes the size of the page, so it cannot just be dropped and sends the page to the rasteriser. */
const PAGE_KEYS = ['Group', 'Tabs', 'StructParents', 'ID', 'PZ', 'SeparationInfo', 'Metadata'];

/** The graphics state keys of PDF 1.4 transparency, and the two that only go with it. */
const EXTGSTATE_KEYS = ['CA', 'ca', 'BM', 'SMask', 'AIS', 'TK'];

/** Image filters newer than PDF 1.3. */
const NEW_FILTERS = new Set(['JBIG2Decode', 'JPXDecode', 'Crypt']);

/** @param {import('pdf-lib').PDFObject | undefined} object @returns {string | undefined} The text of a name; undefined for anything else. */
const text = (object) => (object instanceof PDFName ? object.decodeText() : undefined);

/**
 * Rewrites a PDF/X-4 as PDF 1.3 without transparency, with no other program. The result still needs dressAsPdfX13,
 * exactly like what flatten() returns.
 * @param {Uint8Array} pdfX4  The PDF/X-4 that convert() returned.
 * @param {'x1a' | 'x3'} format  The standard to write.
 * @param {{dpi: number}} options  The resolution of a page that has to become an image.
 * @returns {Promise<Buffer>}
 * @throws {OpenPressError} RASTER_UNSUPPORTED, when a page that has to become an image holds something the engine does not draw.
 */
export async function flattenNative(pdfX4, format, { dpi }) {
  if (format !== 'x1a' && format !== 'x3') throw new Error('Only x1a and x3 are flattened.');
  const doc = await PDFDocument.load(pdfX4, { updateMetadata: false });
  const transparency = transparencyIn(doc);

  for (const [index, page] of doc.getPages().entries()) {
    let reason = transparency[index].kinds.length > 0 ? `transparency (${transparency[index].kinds.join(', ')})` : undefined;
    if (reason === undefined) {
      const problems = cleanPage(doc, page, format);
      if (problems.length > 0) reason = `cannot be written as PDF 1.3 here: ${problems.join('; ')}`;
    }
    if (reason !== undefined) {
      let raster;
      try {
        raster = await rasterisePageNative(pdfX4, index, dpi);
      } catch (error) {
        // Say why the page had to be drawn at all: a page without transparency is drawn only when PDF 1.3 cannot hold it as it is.
        if (error instanceof OpenPressError && error.code === ERROR_CODES.RASTER_UNSUPPORTED) {
          throw new OpenPressError(error.code, `${error.message} (Page ${index + 1} had to become an image: ${reason}.)`, { cause: error });
        }
        throw error;
      }
      replaceWithImage(doc, page, raster);
    }
  }

  cleanCatalog(doc);
  dropUnreachable(doc);
  // PDF 1.3 has no object streams and no cross-reference streams, so pdf-lib must write none.
  return Buffer.from(asPdf13(await doc.save({ useObjectStreams: false })));
}

/**
 * Takes everything newer than PDF 1.3 out of a page that has no transparency, in place. What cannot be taken out is
 * returned, and the page then has to be drawn as an image.
 * @param {PDFDocument} doc
 * @param {import('pdf-lib').PDFPage} page
 * @param {'x1a' | 'x3'} format
 * @returns {string[]} What could not be rewritten.
 */
function cleanPage(doc, page, format) {
  const { context } = doc;
  const problems = [];
  const note = (message) => { if (!problems.includes(message)) problems.push(message); };
  for (const key of PAGE_KEYS) page.node.delete(name(key));
  if (page.node.has(name('UserUnit'))) note('UserUnit');
  if (page.node.has(name('OC'))) note('optional content');

  // A colour operator names its space itself, so the resources never show it. The match errs towards the image: a string that happens to contain "rg" only sends the page to the rasteriser.
  const rgbOperator = /(^|[\s\]>)])(rg|RG)(?=\s|$)/;
  for (const stream of contentStreamsOf(context, page)) {
    if (rgbOperator.test(readStream(stream).toString('latin1'))) note('DeviceRGB colour operator');
  }

  for (const resources of pageResources(page)) {
    for (const state of entriesOf(resources, 'ExtGState')) {
      const dict = dictOf(context.lookup(state));
      if (dict) cleanGraphicsState(dict, note);
    }
    const spaces = resources.lookup(name('ColorSpace'));
    if (spaces instanceof PDFDict) for (const key of spaces.keys()) fixSpace(context, spaces, key, format, note);
    for (const entry of entriesOf(resources, 'XObject')) cleanXObject(context, context.lookup(entry), format, note);
    for (const entry of entriesOf(resources, 'Pattern')) {
      const shading = dictOf(context.lookup(entry))?.lookup(name('Shading'));
      const dict = dictOf(shading);
      if (dict) fixSpace(context, dict, name('ColorSpace'), format, note);
    }
    for (const entry of entriesOf(resources, 'Shading')) {
      const dict = dictOf(context.lookup(entry));
      if (dict) fixSpace(context, dict, name('ColorSpace'), format, note);
    }
    for (const entry of entriesOf(resources, 'Font')) cleanFont(context, context.lookup(entry), note);
  }
  return problems;
}

/**
 * The content streams of a page, and of the forms and tiling patterns it names.
 * @param {import('pdf-lib').PDFContext} context
 * @param {import('pdf-lib').PDFPage} page
 * @returns {PDFRawStream[]}
 */
function contentStreamsOf(context, page) {
  const contents = context.lookup(page.node.get(name('Contents')));
  const streams = (contents instanceof PDFArray ? contents.asArray().map((item) => context.lookup(item)) : [contents]);
  for (const resources of pageResources(page)) {
    for (const kind of ['XObject', 'Pattern']) {
      for (const entry of entriesOf(resources, kind)) {
        const object = context.lookup(entry);
        if (object instanceof PDFRawStream && !object.dict.has(name('Width'))) streams.push(object);
      }
    }
  }
  return streams.filter((stream) => stream instanceof PDFRawStream);
}

/**
 * A graphics state of a page without transparency can only hold neutral values. They go, so that no key of PDF 1.4 is left.
 * @param {PDFDict} state
 * @param {(message: string) => void} note
 */
function cleanGraphicsState(state, note) {
  for (const key of EXTGSTATE_KEYS) {
    const value = state.lookup(name(key));
    const neutral = value === undefined
      || (value instanceof PDFNumber && value.asNumber() === 1)
      || (key === 'BM' && ['Normal', 'Compatible'].includes(text(value instanceof PDFArray ? value.lookup(0) : value)))
      || (key === 'SMask' && value === name('None'))
      || key === 'AIS' || key === 'TK';
    if (!neutral) note(`graphics state /${key}`);
    else state.delete(name(key));
  }
}

/**
 * Takes what is newer than PDF 1.3 out of a form or an image, and notes what cannot be taken out of an image: soft
 * edges, 16 bits per component, a filter PDF 1.3 does not know, a colour space the standard does not allow.
 * @param {import('pdf-lib').PDFContext} context
 * @param {import('pdf-lib').PDFObject | undefined} xobject
 * @param {'x1a' | 'x3'} format
 * @param {(message: string) => void} note
 */
function cleanXObject(context, xobject, format, note) {
  const dict = dictOf(xobject);
  if (!dict) return;
  if (dict.get(name('Subtype')) !== name('Image')) {
    dict.delete(name('Group'));
    dict.delete(name('OC'));
    dict.delete(name('Metadata'));
    return;
  }
  if (dict.has(name('SMask')) || dict.has(name('SMaskInData'))) note('image mask with soft edges');
  if (dict.has(name('OC'))) note('optional content');
  const bits = dict.lookup(name('BitsPerComponent'));
  if (bits instanceof PDFNumber && bits.asNumber() === 16) note('image with 16 bits per component');
  const filters = dict.lookup(name('Filter'));
  for (const filter of filters instanceof PDFArray ? filters.asArray().map((item) => context.lookup(item)) : [filters]) {
    if (NEW_FILTERS.has(text(filter))) note(`image filter ${text(filter)}`);
  }
  dict.delete(name('Metadata'));
  if (dict.get(name('ImageMask')) !== undefined) return;
  fixSpace(context, dict, name('ColorSpace'), format, note);
}

/**
 * Checks one colour space, held at owner[key], against what PDF/X-1a and PDF/X-3 allow, and rewrites what can be rewritten
 * without changing a number: an ICC profile for one or four inks becomes DeviceGray or DeviceCMYK in x1a.
 * @param {import('pdf-lib').PDFContext} context
 * @param {PDFDict | PDFArray} owner
 * @param {PDFName | number} key
 * @param {'x1a' | 'x3'} format
 * @param {(message: string) => void} note
 */
function fixSpace(context, owner, key, format, note) {
  const space = context.lookup(owner.get(key));
  if (space === undefined) return;
  const set = (value) => owner.set(key, value);
  const kind = text(space instanceof PDFArray ? context.lookup(space.get(0)) : space);
  if (kind === undefined || ['DeviceGray', 'DeviceCMYK', 'Pattern', 'G', 'CMYK'].includes(kind) && !(space instanceof PDFArray)) return;
  switch (kind) {
    case 'DeviceRGB': case 'CalRGB': case 'RGB':
      note(`${kind} colour`);
      break;
    case 'CalGray': case 'Lab':
      if (format === 'x1a') note(`${kind} colour in PDF/X-1a`);
      break;
    case 'DeviceN':
      note('DeviceN colour');
      break;
    case 'ICCBased': {
      const profile = context.lookup(space.get(1));
      const n = profile instanceof PDFStream ? profile.dict.lookup(name('N')) : undefined;
      const count = n instanceof PDFNumber ? n.asNumber() : 0;
      if (format === 'x3') break;
      if (count === 4) set(name('DeviceCMYK'));
      else if (count === 1) set(name('DeviceGray'));
      else note('ICCBased colour for three inks in PDF/X-1a');
      break;
    }
    case 'Indexed': case 'I': case 'Pattern':
      fixSpace(context, space, 1, format, note);
      break;
    case 'Separation':
      fixSpace(context, space, 2, format, note);
      break;
    default:
  }
}

/**
 * PDF 1.3 knows CFF fonts, but not an OpenType file around them (PDF 1.6). The CFF table is lifted out of the wrapper.
 * @param {import('pdf-lib').PDFContext} context
 * @param {import('pdf-lib').PDFObject | undefined} font
 * @param {(message: string) => void} note
 */
function cleanFont(context, font, note) {
  const dict = dictOf(font);
  if (!dict) return;
  const descendants = dict.lookup(name('DescendantFonts'));
  const fonts = descendants instanceof PDFArray ? descendants.asArray().map((item) => dictOf(context.lookup(item))) : [dict];
  for (const face of fonts) {
    if (!face || face.get(name('Subtype')) === name('Type3')) continue;
    const descriptor = dictOf(context.lookup(face.get(name('FontDescriptor'))));
    if (!descriptor) { note('font without a descriptor'); continue; }
    if (!descriptor.has(name('FontFile')) && !descriptor.has(name('FontFile2')) && !descriptor.has(name('FontFile3'))) { note('font not embedded'); continue; }
    const file = context.lookup(descriptor.get(name('FontFile3')));
    if (!(file instanceof PDFRawStream) || text(file.dict.lookup(name('Subtype'))) !== 'OpenType') continue;
    const cff = cffTable(readStream(file));
    if (cff === undefined) { note('OpenType font with TrueType outlines in a FontFile3'); continue; }
    const cid = text(face.get(name('Subtype'))) === 'CIDFontType0';
    descriptor.set(name('FontFile3'), context.register(context.flateStream(cff, { Subtype: cid ? 'CIDFontType0C' : 'Type1C' })));
  }
}

/**
 * @param {Buffer} sfnt  An OpenType file.
 * @returns {Buffer | undefined} The 'CFF ' table, or undefined when the file has none.
 */
function cffTable(sfnt) {
  const count = sfnt.readUInt16BE(4);
  for (let i = 0; i < count; i += 1) {
    const entry = 12 + i * 16;
    if (sfnt.toString('latin1', entry, entry + 4) === 'CFF ') {
      const offset = sfnt.readUInt32BE(entry + 8);
      return sfnt.subarray(offset, offset + sfnt.readUInt32BE(entry + 12));
    }
  }
  return undefined;
}

/**
 * Makes the page one image of its whole media box: the raster is a DeviceCMYK image, Flate compressed, stretched
 * over the exact box by the matrix.
 * @param {PDFDocument} doc
 * @param {import('pdf-lib').PDFPage} page
 * @param {{width: number, height: number, cmyk?: Uint8Array, flate?: Uint8Array}} raster  The pixels as rasterisePageNative gives them: cmyk, or flate when they are already compressed.
 */
function replaceWithImage(doc, page, { width, height, cmyk, flate }) {
  const { context } = doc;
  const entries = { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: 'DeviceCMYK', BitsPerComponent: 8 };
  const image = context.register(flate === undefined
    ? context.flateStream(cmyk, entries)
    : PDFRawStream.of(context.obj({ ...entries, Filter: 'FlateDecode', Length: flate.length }), flate));
  const { x, y, width: w, height: h } = page.getMediaBox();
  const content = `q ${w} 0 0 ${h} ${x} ${y} cm /Im0 Do Q`;
  for (const key of [...PAGE_KEYS, 'UserUnit', 'OC']) page.node.delete(name(key));
  page.node.set(name('Contents'), context.register(context.flateStream(content)));
  page.node.set(name('Resources'), context.obj({ XObject: { Im0: image }, ProcSet: ['PDF', 'ImageC'] }));
}

/**
 * Takes out of the catalog what is newer than PDF 1.3, or of no use to PDF/X-1a and PDF/X-3.
 * @param {PDFDocument} doc
 */
function cleanCatalog(doc) {
  for (const key of CATALOG_KEYS) doc.catalog.delete(name(key));
}

/**
 * pdf-lib writes every object of the context, named or not. What the flattened pages used to draw with, and the
 * metadata stream, would otherwise stay in the file.
 * @param {PDFDocument} doc
 */
function dropUnreachable(doc) {
  const { context } = doc;
  const seen = new Set();
  const stack = [context.trailerInfo.Root, context.trailerInfo.Info];
  while (stack.length > 0) {
    const object = stack.pop();
    if (object instanceof PDFRef) {
      if (seen.has(object.tag)) continue;
      seen.add(object.tag);
      stack.push(context.lookup(object));
    } else if (object instanceof PDFStream) stack.push(object.dict);
    else if (object instanceof PDFDict) stack.push(...object.values());
    else if (object instanceof PDFArray) stack.push(...object.asArray());
  }
  for (const [ref] of [...context.enumerateIndirectObjects()]) if (!seen.has(ref.tag)) context.delete(ref);
}
