// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// The native engine: the pages of a PDF drawn as CMYK pixels by the rasteriser of src/raster/, with no other
// program. This file chooses the engine, turns what the rasteriser refuses into an OpenPressError, and draws a
// very large page in bands so that it is never held whole.

import { once } from 'node:events';
import { createDeflate, deflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { ERROR_CODES, OpenPressError } from './errors.js';
import { RasterError } from './raster/error.js';
import { Renderer } from './raster/raster.js';

/** @typedef {'native' | 'ghostscript'} Engine */

/** What draws the pages of x1a, x3 and tiff. The first is the default, and needs nothing but this tool. @type {Engine[]} */
export const ENGINES = ['native', 'ghostscript'];

/**
 * When a page is drawn in bands. Only tests give other numbers.
 * @typedef {object} BandLimits
 * @property {number} wholePagePixels  A page of more pixels than this is drawn in bands.
 * @property {number} bandPixels  About how many pixels one band has.
 */

/** 40 million pixels are 160 MB of CMYK, and 8 million are 32 MB. @type {BandLimits} */
const BAND_LIMITS = { wholePagePixels: 40e6, bandPixels: 8e6 };

/** The way out of a refusal, true for the command line, the library and the MCP tool. */
const WAY_OUT = 'Use Ghostscript for this file: --engine ghostscript on the command line, engine: \'ghostscript\' in the library and the tool.';

/**
 * The engine to use: the option when it is given, otherwise the environment variable OPEN_PRESS_ENGINE, otherwise the native one.
 * @param {string} [option]
 * @returns {Engine}
 * @throws {OpenPressError} When the option, or the variable, names no engine.
 */
export function engineOf(option) {
  if (option !== undefined) {
    if (!ENGINES.includes(option)) throw new OpenPressError(ERROR_CODES.INVALID_OPTION, `The engine is one of ${ENGINES.join(', ')}.`);
    return option;
  }
  const variable = process.env.OPEN_PRESS_ENGINE;
  if (!variable) return ENGINES[0];
  if (!ENGINES.includes(variable)) throw new OpenPressError(ERROR_CODES.INVALID_OPTION, `OPEN_PRESS_ENGINE is one of ${ENGINES.join(', ')}.`);
  return variable;
}

/**
 * @param {unknown} error
 * @returns {unknown} A refusal of the rasteriser as an OpenPressError that names the feature, the page and the way out. Any other error as it is.
 */
function asOpenPressError(error) {
  if (!(error instanceof RasterError)) return error;
  const what = error.unexpected
    ? `the native engine could not draw this page (${error.feature}).`
    : `${error.feature} is not supported by the native engine.`;
  return new OpenPressError(ERROR_CODES.RASTER_UNSUPPORTED, `Page ${error.page}: ${what} ${WAY_OUT}`, { cause: error });
}

// One parsed document per PDF given, so that an export of many pages parses the file once.
const parsed = new WeakMap();

/**
 * Sets a page up for drawing.
 * @param {Uint8Array} pdfBytes
 * @param {number} pageIndex
 * @param {number} dpi
 * @param {BandLimits} limits
 * @returns {Promise<{renderer: Renderer, bandRows: number | null}>} bandRows is how many rows a band has, or null for a page small enough to draw whole.
 */
async function openPage(pdfBytes, pageIndex, dpi, limits) {
  let document = parsed.get(pdfBytes);
  if (document === undefined) {
    document = await PDFDocument.load(pdfBytes, { updateMetadata: false });
    parsed.set(pdfBytes, document);
  }
  try {
    const renderer = new Renderer(document, pageIndex, dpi);
    const whole = renderer.width * renderer.height <= limits.wholePagePixels;
    return { renderer, bandRows: whole ? null : Math.max(1, Math.floor(limits.bandPixels / renderer.width)) };
  } catch (error) {
    throw asOpenPressError(error);
  }
}

/**
 * @param {Renderer} renderer
 * @returns {Uint8Array} The whole page.
 */
function wholePage(renderer) {
  try {
    return renderer.renderRows(0, renderer.height);
  } catch (error) {
    throw asOpenPressError(error);
  }
}

/**
 * @param {Renderer} renderer
 * @param {number} rows
 * @returns {Generator<Uint8Array>} The bands of the page, from the top.
 */
function* bandsOf(renderer, rows) {
  try {
    yield* renderer.renderBands(rows);
  } catch (error) {
    throw asOpenPressError(error);
  }
}

/**
 * Draws one page of a PDF as CMYK pixels, for the image of a flattened page. The pixels are in the inks of the
 * PDF: no profile is applied here, and the caller embeds the profile.
 * A page too big to hold whole comes back as flate: the same pixels, already compressed as one Flate stream,
 * drawn and compressed band by band.
 * @param {Uint8Array} pdfBytes  The whole PDF.
 * @param {number} pageIndex  From 0.
 * @param {number} dpi
 * @param {BandLimits} [limits]  For tests.
 * @returns {Promise<{width: number, height: number, cmyk?: Uint8Array, flate?: Buffer}>} cmyk holds width * height * 4
 *   bytes, rows from the top, the four inks of a pixel together, 255 for full ink.
 * @throws {OpenPressError} RASTER_UNSUPPORTED, when the page holds something the engine does not draw.
 */
export async function rasterisePageNative(pdfBytes, pageIndex, dpi, limits = BAND_LIMITS) {
  const { renderer, bandRows } = await openPage(pdfBytes, pageIndex, dpi, limits);
  const { width, height } = renderer;
  if (bandRows === null) return { width, height, cmyk: wholePage(renderer) };
  const deflate = createDeflate({ level: 6 });
  const chunks = [];
  deflate.on('data', (chunk) => chunks.push(chunk));
  const finished = once(deflate, 'end');
  for (const band of bandsOf(renderer, bandRows)) {
    if (!deflate.write(band)) await once(deflate, 'drain');
  }
  deflate.end();
  await finished;
  return { width, height, flate: Buffer.concat(chunks) };
}

/**
 * Draws one page of a PDF for a TIFF: as one run of pixels, or, for a page too big to hold whole, as strips of
 * rows, each compressed with Deflate as soon as it is drawn.
 * @param {Uint8Array} pdfBytes  The whole PDF.
 * @param {number} pageIndex  From 0.
 * @param {number} dpi
 * @param {BandLimits} [limits]  For tests.
 * @returns {Promise<{width: number, height: number, data?: Uint8Array, strips?: Buffer[], rowsPerStrip?: number}>} What writeTiff takes.
 * @throws {OpenPressError} RASTER_UNSUPPORTED, when the page holds something the engine does not draw.
 */
export async function rasterisePageForTiff(pdfBytes, pageIndex, dpi, limits = BAND_LIMITS) {
  const { renderer, bandRows } = await openPage(pdfBytes, pageIndex, dpi, limits);
  const { width, height } = renderer;
  if (bandRows === null) return { width, height, data: wholePage(renderer) };
  const strips = [];
  for (const band of bandsOf(renderer, bandRows)) strips.push(deflateSync(band, { level: 6 }));
  return { width, height, strips, rowsPerStrip: bandRows };
}
