// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { PDFDocument } from 'pdf-lib';
import { ERROR_CODES, OpenPressError } from './errors.js';
import { readFacts } from './facts.js';
import { flatten } from './flatten.js';
import { flattenNative } from './flattennative.js';
import { GHOSTSCRIPT_MISSING, ghostscriptVersion } from './ghostscript.js';
import { asPdf13 } from './pdfx.js';
import { dressAsPdfX13 } from './pdfx13.js';
import { comparePages } from './pixels.js';
import { writeTiff } from './raster/tiff.js';
import { engineOf, rasterisePageForTiff } from './rasterisenative.js';
import { toTiffPages, withSoftware } from './tiff.js';
import { dropPlainGroups, transparencyIn } from './transparency.js';
import { PRODUCER } from './version.js';

/** @typedef {'x4' | 'x1a' | 'x3' | 'tiff'} Format */

/** The formats exportAs writes. x4 is what convert returns, and the only one where nothing is drawn or rewritten. @type {Format[]} */
export const FORMATS = ['x4', 'x1a', 'x3', 'tiff'];

/** The resolution of TIFF pages and of flattened pages, unless another is asked for. @type {number} */
export const DEFAULT_DPI = 300;

/** The lowest and highest resolutions accepted. Below, a page is a blur; above, a file nobody can open. */
export const MIN_DPI = 72;
export const MAX_DPI = 2400;

/**
 * @typedef {object} ExportReport
 * @property {Format} format
 * @property {number} pages                 How many pages the PDF/X-4 has.
 * @property {number | null} dpi            The resolution used. null for x4, where nothing becomes pixels.
 * @property {import('./rasterisenative.js').Engine | null} engine  What drew or rewrote the pages. null for x4.
 * @property {string | null} ghostscript    The version of Ghostscript, when Ghostscript did the work. null otherwise.
 * @property {import('./transparency.js').PageTransparency[]} transparency  Where the PDF/X-4 uses transparency.
 * @property {import('./pixels.js').PagePixels[]} pixels  What flattening did, for x1a and x3. Empty otherwise.
 */

/**
 * The PDF/X-4 as Ghostscript should read it. Ghostscript flattens every page that names a transparency group, also
 * a group that changes nothing, so those groups are taken off first and both engines flatten the same pages.
 * @param {Uint8Array} pdfX4
 * @returns {Promise<Uint8Array>}  The same bytes when there was nothing to take off.
 */
async function withoutPlainGroups(pdfX4) {
  const doc = await PDFDocument.load(pdfX4, { updateMetadata: false });
  return dropPlainGroups(doc) ? doc.save({ useObjectStreams: false }) : pdfX4;
}

/**
 * Writes the PDF/X-4 that convert returned in another format.
 * x1a and x3 give one PDF 1.3 file with its transparency flattened. tiff gives one CMYK TIFF per page.
 * x4 gives the same bytes back.
 * The native engine does the work, with no other program. It refuses a PDF that holds something it does not draw;
 * the engine 'ghostscript' then does the work with Ghostscript, which must be on the machine.
 * @param {Uint8Array} pdfX4
 * @param {Format} [format]
 * @param {{dpi?: number, engine?: import('./rasterisenative.js').Engine}} [options]  engine is 'native' unless given;
 *   the environment variable OPEN_PRESS_ENGINE changes that default.
 * @returns {Promise<{files: Uint8Array[], report: ExportReport}>}
 * @throws {OpenPressError} RASTER_UNSUPPORTED when the native engine refuses the PDF, GHOSTSCRIPT_MISSING when the
 *   engine 'ghostscript' is asked for and Ghostscript is not installed. Nothing is returned then.
 */
export async function exportAs(pdfX4, format = 'x4', options = {}) {
  // The checks come first, so a bad format, resolution or engine is refused before any PDF is read.
  const { dpi = DEFAULT_DPI, engine: engineOption } = options;
  if (!FORMATS.includes(format)) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, `The format is one of ${FORMATS.join(', ')}.`);
  }
  if (typeof dpi !== 'number' || !Number.isFinite(dpi) || dpi < MIN_DPI || dpi > MAX_DPI) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, `The resolution is a number of dots per inch from ${MIN_DPI} to ${MAX_DPI}, such as ${DEFAULT_DPI}.`);
  }
  // Only the option is checked here. OPEN_PRESS_ENGINE is read further down, when an engine is needed: x4 needs none.
  if (engineOption !== undefined) engineOf(engineOption);

  const source = await PDFDocument.load(pdfX4, { updateMetadata: false });
  const report = {
    format,
    pages: source.getPageCount(),
    dpi: null,
    engine: null,
    ghostscript: null,
    transparency: transparencyIn(source),
    pixels: [],
  };

  // x4 is what convert already wrote: nothing to do, and no engine needed.
  if (format === 'x4') return { files: [pdfX4], report };

  // Read the facts before looking for Ghostscript, so a PDF that convert did not write is refused as such on every machine.
  const facts = readFacts(source);
  const engine = engineOf(engineOption);
  // Ghostscript is looked for only when it is asked for.
  const ghostscript = engine === 'ghostscript' ? await ghostscriptVersion() : null;
  if (engine === 'ghostscript' && ghostscript === null) throw new OpenPressError(ERROR_CODES.GHOSTSCRIPT_MISSING, GHOSTSCRIPT_MISSING);
  Object.assign(report, { dpi, engine, ghostscript });

  // pixels stays empty for a TIFF: it is pixels by nature.
  if (format === 'tiff' && engine === 'native') {
    const files = [];
    for (let index = 0; index < report.pages; index += 1) {
      const page = await rasterisePageForTiff(pdfX4, index, dpi);
      files.push(writeTiff({ ...page, dpi, profile: facts.profile.bytes, software: PRODUCER }));
    }
    return { files, report };
  }
  if (format === 'tiff') {
    const pages = await toTiffPages(pdfX4, { profile: facts.profile.bytes, dpi });
    const software = `${PRODUCER}, with Ghostscript ${ghostscript}`;
    return { files: pages.map((page) => withSoftware(page, software)), report };
  }

  const flatBytes = engine === 'native'
    ? await flattenNative(pdfX4, format, { dpi })
    : await flatten(await withoutPlainGroups(pdfX4), format, { profile: facts.profile.bytes, dpi });
  const flat = await PDFDocument.load(flatBytes, { updateMetadata: false });
  // Compare before dressing: the comparison reads the file as the engine wrote it.
  report.pixels = comparePages(source, flat, { dpi, transparency: report.transparency });
  // The native engine stretches the image of a flattened page over the exact page. comparePages measures a share by the
  // pixel count, which is a whole number, so it can come out a hair under the whole page.
  if (engine === 'native') report.pixels = report.pixels.map((page) => (page.flattened ? { ...page, share: 1 } : page));
  dressAsPdfX13(flat, format, facts);
  // PDF 1.3 has no object streams, so pdf-lib must not write any.
  return { files: [asPdf13(await flat.save({ useObjectStreams: false }))], report };
}
