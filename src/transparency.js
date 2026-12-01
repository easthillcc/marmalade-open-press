// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFNumber, PDFStream } from 'pdf-lib';
import { name } from './pdf.js';
import { dictOf, entriesOf, pageResources } from './resources.js';

/** @typedef {'opacity' | 'blend mode' | 'soft mask' | 'transparency group'} TransparencyKind */

/**
 * @typedef {object} PageTransparency
 * @property {number} page               The page number, from 1.
 * @property {TransparencyKind[]} kinds  What the page uses, in the order of KINDS. Empty when it uses none.
 */

/** The order in which the kinds are listed. @type {TransparencyKind[]} */
const KINDS = ['opacity', 'blend mode', 'soft mask', 'transparency group'];

/**
 * A group that names no colour space of its own and is not a knockout group. Chromium wraps parts of a page in such
 * groups, also on pages that paint with no transparency at all (one mix-blend-mode puts them on every later page).
 * On a page with no opacity, blend mode or soft mask, everything in the group is opaque and painted over what is
 * under it, so the page prints the same with the group as without it: such a group alone is not transparency.
 */
const PLAIN_GROUP = 'plain group';

/**
 * Says where a PDF uses transparency, page by page. Useful before choosing a format: PDF/X-1a and
 * PDF/X-3 cannot carry transparency, so the answer says what a flattening step would have to handle.
 * @param {Uint8Array} pdfBytes
 * @returns {Promise<PageTransparency[]>} One entry for every page, in page order.
 */
export async function findTransparency(pdfBytes) {
  return transparencyIn(await PDFDocument.load(pdfBytes, { updateMetadata: false }));
}

/**
 * The same as findTransparency, for a document that is already loaded. The page's own resources
 * and everything nested in them are read, because Ghostscript flattens by what a page names, not
 * only by what it paints.
 * @param {PDFDocument} doc
 * @returns {PageTransparency[]} One entry for every page, in page order.
 */
export function transparencyIn(doc) {
  return doc.getPages().map((page, index) => {
    const used = new Set();
    for (const resources of pageResources(page)) {
      for (const kind of kindsInResources(doc, resources)) used.add(kind);
    }
    // A plain group counts only next to something that makes it matter.
    if (used.delete(PLAIN_GROUP) && used.size > 0) used.add('transparency group');
    return { page: index + 1, kinds: KINDS.filter((kind) => used.has(kind)) };
  });
}

/**
 * Takes the plain groups off the forms of the pages that use no transparency, in place, so that a program which
 * flattens every page that names a group (Ghostscript does) leaves those pages as they are. A form that a page with
 * transparency names too keeps its group, because there the group can matter.
 * @param {PDFDocument} doc
 * @returns {boolean} True when a group was taken off.
 */
export function dropPlainGroups(doc) {
  const transparency = transparencyIn(doc);
  /** @param {import('pdf-lib').PDFPage} page @returns {PDFDict[]} The forms the page names that are plain groups. */
  const plainForms = (page) => pageResources(page)
    .flatMap((resources) => entriesOf(resources, 'XObject'))
    .map((entry) => dictOf(doc.context.lookup(entry)))
    .filter((xobject) => xobject !== undefined && kindsOfXObject(doc, xobject).includes(PLAIN_GROUP));
  const pages = doc.getPages();
  const kept = new Set(pages.filter((page, index) => transparency[index].kinds.length > 0).flatMap(plainForms));
  let dropped = false;
  for (const [index, page] of pages.entries()) {
    if (transparency[index].kinds.length > 0) continue;
    for (const form of plainForms(page)) {
      if (kept.has(form)) continue;
      form.delete(name('Group'));
      dropped = true;
    }
  }
  return dropped;
}

/**
 * The kinds one resources dictionary names, in no particular order. The categories are read on
 * their own, so a resources dictionary with both graphics states and XObjects reports both.
 * @param {PDFDocument} doc
 * @param {PDFDict} resources
 * @returns {(TransparencyKind | typeof PLAIN_GROUP)[]} The kinds named, possibly repeated.
 */
function kindsInResources(doc, resources) {
  const kinds = [];
  for (const entry of entriesOf(resources, 'ExtGState')) {
    kinds.push(...kindsOfGraphicsState(doc, entry));
  }
  for (const entry of entriesOf(resources, 'XObject')) {
    kinds.push(...kindsOfXObject(doc, entry));
  }
  return kinds;
}

/**
 * The kinds one graphics state names. A state that is not a dictionary has nothing to say.
 * @param {PDFDocument} doc
 * @param {import('pdf-lib').PDFObject} entry  The value of the ExtGState entry, possibly a reference.
 * @returns {TransparencyKind[]}
 */
function kindsOfGraphicsState(doc, entry) {
  const state = dictOf(doc.context.lookup(entry));
  if (state === undefined) return [];
  const kinds = [];
  if (hasOpacity(state)) kinds.push('opacity');
  if (hasBlendMode(state)) kinds.push('blend mode');
  // /SMask /None switches a mask off and is a name, not a dictionary, so only a real mask counts.
  if (state.lookup(name('SMask')) instanceof PDFDict) kinds.push('soft mask');
  return kinds;
}

/**
 * An opacity is either the fill (ca) or the stroke (CA). Only a value other than 1 is
 * transparency: an opacity of exactly 1 paints as opaque.
 * @param {PDFDict} state
 * @returns {boolean}
 */
function hasOpacity(state) {
  return ['ca', 'CA'].some((key) => {
    const value = state.lookup(name(key));
    return value instanceof PDFNumber && value.asNumber() !== 1;
  });
}

/**
 * A blend mode can be a single name or an array of names, tried in order. The first name is the
 * one in use. Normal and Compatible both paint as plain source-over, so neither is transparency.
 * @param {PDFDict} state
 * @returns {boolean}
 */
function hasBlendMode(state) {
  const value = state.lookup(name('BM'));
  const mode = value instanceof PDFArray ? value.lookup(0) : value;
  return mode !== undefined && mode !== name('Normal') && mode !== name('Compatible');
}

/**
 * The kinds one XObject names. An image is transparent only through a mask. A form is transparent
 * when it is a group, since a group is composited as a unit; a plain group is named apart, because
 * it is transparency only on a page that has some other kind. Anything else is not read.
 * @param {PDFDocument} doc
 * @param {import('pdf-lib').PDFObject} entry  The value of the XObject entry, possibly a reference.
 * @returns {(TransparencyKind | typeof PLAIN_GROUP)[]}
 */
function kindsOfXObject(doc, entry) {
  const xobject = dictOf(doc.context.lookup(entry));
  if (xobject === undefined) return [];
  if (xobject.get(name('Subtype')) === name('Image')) {
    return hasImageMask(xobject) ? ['soft mask'] : [];
  }
  const group = xobject.lookup(name('Group'));
  if (!(group instanceof PDFDict)) return [];
  const plain = group.lookup(name('CS')) === undefined && group.lookup(name('K')) !== PDFBool.True;
  return [plain ? PLAIN_GROUP : 'transparency group'];
}

/**
 * An image masks itself with a separate image (SMask), or with the alpha band in its own data
 * (SMaskInData, where any value other than 0 turns it on).
 * @param {PDFDict} xobject
 * @returns {boolean}
 */
function hasImageMask(xobject) {
  if (xobject.lookup(name('SMask')) instanceof PDFStream) return true;
  const inData = xobject.lookup(name('SMaskInData'));
  return inData instanceof PDFNumber && inData.asNumber() !== 0;
}
