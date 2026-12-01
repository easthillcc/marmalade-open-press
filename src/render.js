// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { ERROR_CODES, OpenPressError } from './errors.js';
import { exactPageBoxes } from './exactboxes.js';
import { readPageSize } from './pagerule.js';
import { defaultPageCss, namesPageSize, parsePageSize } from './pagesize.js';
import { VERSION } from './version.js';

/**
 * @typedef {object} RenderOptions
 * @property {number} [bleed]  Millimetres added on every side of the A5 page that a page without a size of its own is
 *   printed on. Default 0. A page that names its own size keeps it, because its bleed is already part of it.
 * @property {number} [timeout]  Milliseconds to wait for the page to load. Default 30000, which is Playwright's own
 *   limit. 0 means no limit.
 * @property {'load' | 'domcontentloaded' | 'networkidle'} [waitUntil]  When the page counts as loaded. Default
 *   'networkidle', so images and web fonts have arrived before the page is printed.
 * @property {import('playwright').Browser} [browser]  A browser the caller already launched. render then opens its own
 *   page in it and closes only that page, never the browser, so one Chromium can print many PDFs. Playwright is not
 *   loaded at all when this is given.
 * @property {(address: string) => void} [onMissing]  Called once for each file the page asks for and does not get: an
 *   image, a stylesheet, a font or a script that is not there, or that its server refuses. The page is printed all
 *   the same, with Chromium's broken-image mark or a fallback font in its place, so this is the only sign of it.
 */

/** The moments a page can be called loaded at. @type {readonly string[]} */
const WAIT_UNTIL = ['load', 'domcontentloaded', 'networkidle'];

/** What is said when Playwright has no Chromium to launch. One line, with the way out. @type {string} */
export const CHROMIUM_MISSING = 'Chromium is not installed for Playwright. Install it with "npx playwright install chromium" in a project that has this package, or with "npx -y -p marmalade-open-press playwright install chromium" when it runs through npx.';

/**
 * Starts Chromium. Playwright is loaded only here, so a program that never draws a page (convert alone, for example)
 * does not pay for it, and does not need it installed. Playwright's own message for a missing browser is a box of
 * several lines, so one plain line replaces it.
 * @returns {Promise<import('playwright').Browser>}
 */
async function launchChromium() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (error) {
    // Node's message names the package it could not find ("Cannot find package 'playwright' imported from ..."), so a
    // module that Playwright itself needs, or any other, is not mistaken for Playwright being absent.
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find package 'playwright' /.test(error.message)) {
      throw new OpenPressError(ERROR_CODES.PLAYWRIGHT_MISSING, 'Playwright is needed to draw a page. Install it with "npm install playwright", then "npx playwright install chromium".', { cause: error });
    }
    throw error;
  }
  try {
    return await chromium.launch();
  } catch (error) {
    if (/Executable doesn't exist/.test(error.message)) throw new OpenPressError(ERROR_CODES.CHROMIUM_MISSING, CHROMIUM_MISSING, { cause: error });
    throw error;
  }
}

/**
 * Works out what Chromium should open for an input.
 *
 * @param {string} input An HTML file path, a URL, or HTML markup.
 * @returns {string | null} The address Chromium opens, or null when the input is markup.
 */
export function inputUrl(input) {
  if (input.trimStart().startsWith('<')) return null;
  if (/^(https?|file):\/\//i.test(input)) return input;
  return pathToFileURL(resolve(input)).href;
}

/**
 * Prints an HTML page to an RGB PDF with Chromium, at exactly the size its @page rule asks for. A page that names no
 * size is printed on A5, plus the bleed on every side.
 *
 * @param {string} input An HTML file path, a URL, or HTML markup.
 * @param {RenderOptions} [options]
 * @returns {Promise<Uint8Array>} An RGB PDF.
 */
export async function render(input, options = {}) {
  const { bleed = 0, timeout = 30000, waitUntil = 'networkidle', browser: given, onMissing } = options;
  if (typeof bleed !== 'number' || !Number.isFinite(bleed) || bleed < 0) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, 'The bleed is a size in millimetres, 0 or more.');
  }
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, 'The timeout is a time in milliseconds, 0 or more, and 0 means no limit.');
  }
  if (!WAIT_UNTIL.includes(waitUntil)) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, 'The waitUntil option is "load", "domcontentloaded" or "networkidle".');
  }
  if (given !== undefined && typeof given?.newPage !== 'function') {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, 'The browser option is a Playwright browser that is already launched.');
  }
  if (onMissing !== undefined && typeof onMissing !== 'function') {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, 'The onMissing option is a function, called with the address of each file the page did not get.');
  }
  const url = inputUrl(input);
  if (url !== null && url.startsWith('file:')) {
    // Chromium's own error for a missing file is not worth showing a person, so check first.
    await access(new URL(url)).catch(() => {
      throw new OpenPressError(ERROR_CODES.INPUT_NOT_FOUND, `Cannot read ${input}.`);
    });
  }

  // A browser the caller gave is theirs to close. Only what render opened itself is closed here.
  const browser = given ?? await launchChromium();
  let page;
  try {
    page = await browser.newPage();
    if (onMissing !== undefined) watchMissing(page, onMissing);
    // 'networkidle' by default, so images and web fonts have arrived before the page is printed.
    try {
      if (url !== null) {
        await page.goto(url, { waitUntil, timeout });
      } else {
        await page.setContent(input, { waitUntil, timeout });
      }
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw new OpenPressError(ERROR_CODES.PAGE_TIMEOUT, `The page did not finish loading within ${timeout} ms.`, { cause: error });
      }
      throw error;
    }
    return await withCreator(await printAtSize(page, bleed));
  } finally {
    if (given === undefined) await browser.close();
    else await page?.close();
  }
}

/**
 * Tells of every file the page asks for and does not get, each address once. The page itself is not one of them: when
 * it cannot be had, the run fails. A request the page gave up by itself (aborted) is not a missing file.
 * @param {import('playwright').Page} page  A page that has not loaded anything yet.
 * @param {(address: string) => void} onMissing
 * @returns {void}
 */
function watchMissing(page, onMissing) {
  const told = new Set();
  /** @param {import('playwright').Request} request */
  const tell = (request) => {
    const address = request.url();
    if (request.isNavigationRequest() || told.has(address)) return;
    told.add(address);
    onMissing(address);
  };
  page.on('requestfailed', (request) => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') tell(request);
  });
  page.on('response', (response) => {
    if (response.status() >= 400) tell(response.request());
  });
}

/**
 * Names this tool as the Creator of a page it drew, next to Chromium, which did the drawing.
 * convert copies the Creator into the XMP as xmp:CreatorTool, so both places agree.
 * @param {Uint8Array} pdf  The PDF Chromium wrote.
 * @returns {Promise<Uint8Array>} The same PDF with the new Creator.
 */
async function withCreator(pdf) {
  // Chromium's title and dates are kept, which is why updateMetadata is off.
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  doc.setCreator(`Marmalade Open Press ${VERSION}, with Chromium`);
  return doc.save();
}

/**
 * Paints the canvas colour under the whole page. Chromium paints the root background only over its layout viewport,
 * which it rounds to whole CSS pixels, so a page whose size is not a whole number of pixels can leave a strip of up
 * to half a pixel unpainted on the right or bottom edge. The content is not moved or scaled; only the strip is filled.
 *
 * A fixed element repeats on every printed page, paints just above the canvas and under everything else, and Chromium
 * clips it to the exact page, so it fills the rounded-off strip with the same colour. A custom element name keeps
 * author rules such as `div { ... }` off it. It is prepended, not appended: an appended element would make a blank
 * last page when the last element has break-after: page.
 *
 * @param {import('playwright').Page} page  A page that has loaded.
 * @returns {Promise<[number, number, number] | null>}  The canvas colour as RGB from 0 to 1, for exactPageBoxes to
 *   paint out to the exact edge, or null when there is none or it is not an opaque rgb() colour.
 */
async function underlayCanvas(page) {
  return page.evaluate(() => {
    const TRANSPARENT = ['rgba(0, 0, 0, 0)', 'transparent'];
    const root = getComputedStyle(document.documentElement);
    const rootPaints = !TRANSPARENT.includes(root.backgroundColor) || root.backgroundImage !== 'none';
    // The root's background is the canvas. Without one, CSS takes the body's background as the canvas colour.
    let colour = root.backgroundColor;
    if (!rootPaints && document.body) colour = getComputedStyle(document.body).backgroundColor;
    if (TRANSPARENT.includes(colour)) return null;
    const el = document.createElement('open-press-underlay');
    el.style.setProperty('all', 'initial', 'important');
    el.style.setProperty('position', 'fixed', 'important');
    el.style.setProperty('inset', '-2px', 'important');
    el.style.setProperty('background-color', colour, 'important');
    el.style.setProperty('z-index', '-2147483647', 'important');
    document.documentElement.prepend(el);
    // A computed sRGB colour reads as rgb() or rgba(). Any other notation, or a colour that is not opaque, is left
    // to the underlay alone.
    const match = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(colour);
    if (match === null || (match[4] !== undefined && Number(match[4]) < 1)) return null;
    return [Number(match[1]) / 255, Number(match[2]) / 255, Number(match[3]) / 255];
  });
}

/**
 * Gives the page a size it does not name itself, as one more @page rule.
 * When no rule of the page sets a size, the rule goes first, so that a rule of the page with a selector, such as
 * @page :first or a named page, still wins for its own pages: Chromium lets the last rule that applies win. When a
 * rule of the page sets only the orientation, the rule goes last, because it has to win over that one.
 * @param {import('playwright').Page} page
 * @param {string} css  The size, such as '154mm 216mm'.
 * @param {boolean} first  True to put the rule before every stylesheet of the page.
 * @returns {Promise<void>}
 */
async function addPageSize(page, css, first) {
  const content = `@page { size: ${css} }`;
  if (!first) {
    await page.addStyleTag({ content });
    return;
  }
  await page.evaluate((text) => {
    const style = document.createElement('style');
    style.textContent = text;
    document.documentElement.prepend(style);
  }, content);
}

/**
 * Prints the page at the size its @page rule asks for, or on A5 plus the bleed, and makes the page boxes exact:
 * Chromium rounds a page size to whole points, and exactPageBoxes puts back the size that was asked for. The canvas
 * colour is laid under the page first (see underlayCanvas), so the exact edge is painted too.
 * @param {import('playwright').Page} page  A page that has loaded.
 * @param {number} bleed  Millimetres.
 * @returns {Promise<Uint8Array>}
 */
async function printAtSize(page, bleed) {
  const canvas = await underlayCanvas(page);
  // Backgrounds are kept. A5 is only Chromium's fallback, for a page whose stylesheets could not all be read.
  const print = () => page.pdf({ preferCSSPageSize: true, format: 'A5', printBackground: true });
  const named = await readPageSize(page);
  // A stylesheet that could not be read may set the size, so nothing is assumed and Chromium's own size stands.
  if (named === null) return print();
  const css = namesPageSize(named) ? named : defaultPageCss(named, bleed);
  if (css !== named) await addPageSize(page, css, named === '');
  const size = parsePageSize(css);
  const pdf = await print();
  return size === null ? pdf : exactPageBoxes(pdf, size, canvas);
}
