// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Draws a page of a PDF as CMYK pixels. It is written for the PDFs this tool writes, from the PDF specification
// (ISO 32000-1) alone. What it does not draw it refuses, with a RasterError that names the feature: a page is
// drawn whole, or not at all.
//
// The pixels are in the inks of the PDF: no profile is applied. Text is smoothed, since the edge of a letter
// would otherwise be stairs. Shapes are not: smoothing leaves a pale seam where two shapes of one colour meet.

import { PDFArray, PDFBool, PDFDict, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { name } from '../pdf.js';
import { BLEND_MODES, blendCmyk } from './blend.js';
import { resolveColourSpace } from './colour.js';
import { RasterError } from './error.js';
import { TrueType, pathOfContours } from './font.js';
import { Hinter, HintingUnsupported } from './hinting.js';
import { apply, asRectangle, coverPolygons, coverSpan, fillPolygons, fillPolygonsFine, flatten, invert, multiply, snapToFixed, snapToPixels, strokePolygons, touchSpan } from './geom.js';
import { GlyphCells, boxSize, glyphGrid, insideFontBox, snapGlyphOrigin } from './glyph.js';
import { decodeImage, inlineImageStream } from './image.js';
import { parseContent } from './lexer.js';
import { makeFunction } from './pdffn.js';
import { decodeStream, pageContent, pageResources } from './pdfutil.js';

/** @typedef {import('./geom.js').Matrix} Matrix */
/** @typedef {import('./geom.js').Mask} Mask */
/** @typedef {import('./geom.js').Polygon} Polygon */

/**
 * The colour that fills or strokes. ink is four inks, 0 to 255. With a pattern, ink is not used, and streamMatrix
 * is the matrix of the content stream the pattern was chosen in, which a pattern is placed by.
 * @typedef {{space: import('./colour.js').ColourSpace | null, ink: number[], pattern: PDFDict | PDFRawStream | null, streamMatrix?: Matrix}} Paint
 */

/**
 * A soft mask in device pixels: how much of what is painted shows, 0 to 255, and the value outside its rectangle, 0 to 1.
 * @typedef {Mask & {outside: number}} SoftMask
 */

/**
 * The graphics state (ISO 32000-1, 8.4 and 9.3).
 * @typedef {object} GraphicsState
 * @property {Matrix} matrix  User space to device pixels.
 * @property {Paint} fill
 * @property {Paint} stroke
 * @property {number} lineWidth
 * @property {boolean} strokeAdjust  Stroke adjustment (SA): straight lines along the pixel grid get whole-pixel edges.
 * @property {number} cap  0 butt, 1 round, 2 square.
 * @property {number} join  0 miter, 1 round, 2 bevel.
 * @property {number} miter  The miter limit.
 * @property {number[]} dash
 * @property {number} phase
 * @property {number} fillAlpha  The constant alpha of everything but strokes, 0 to 1.
 * @property {number} strokeAlpha  The constant alpha of strokes.
 * @property {string | null} blendMode  null for Normal.
 * @property {SoftMask | null} softMask
 * @property {Mask | null} clip  null when nothing is clipped.
 * @property {object | null} font
 * @property {number} fontSize
 * @property {number} characterSpacing
 * @property {number} wordSpacing
 * @property {number} horizontalScale  1 for 100%.
 * @property {number} leading
 * @property {number} rise
 * @property {number} renderMode  The text rendering mode, 0 to 7.
 */

/**
 * What paints: one colour, or a function that gives the colour of a pixel.
 * @typedef {{solid: number[]} | {shade: Shader}} Source
 */

/**
 * Gives the colour of the device pixel (x, y): writes four inks, 0 to 255, into out[0] to out[3], and how opaque
 * the pixel is, 0 to 1, into out[4]. out[4] is 1 on entry.
 * @typedef {(x: number, y: number, out: number[]) => void} Shader
 */

const IDENTITY = [1, 0, 0, 1, 0, 0];

/** The operators that put ink on the page: paths, shadings, images and text. */
const PAINTING_OPERATORS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'Do', 'BI', 'Tj', 'TJ', "'", '"']);

/** How far, in user space, the band of a gradient that goes on without end is taken: past any page. */
const FAR = 1e6;

/**
 * @param {number[]} coords  The start and end of an axial shading: x0, y0, x1, y1.
 * @param {boolean} extendStart
 * @param {boolean} extendEnd
 * @returns {number[][]} The four corners, in the space of the shading, of the band across the axis that the gradient paints: from its start, or from far before it when it is extended, to its end, or far past it.
 */
function bandAcrossAxis(coords, extendStart, extendEnd) {
  const [startX, startY, endX, endY] = coords;
  const length = Math.hypot(endX - startX, endY - startY) || 1;
  const alongX = (endX - startX) / length;
  const alongY = (endY - startY) / length;
  const from = extendStart ? -FAR : 0;
  const to = extendEnd ? FAR : length;
  const corner = (distance, across) => [startX + alongX * distance - alongY * across, startY + alongY * distance + alongX * across];
  return [corner(from, -FAR), corner(to, -FAR), corner(to, FAR), corner(from, FAR)];
}

/** The text render modes that paint the inside of the letters, and those that paint their outline. */
const FILLING_TEXT_MODES = new Set([0, 2, 4, 6]);
const STROKING_TEXT_MODES = new Set([1, 2, 5, 6]);

/** The keys of a graphics state dictionary that change nothing in the pixels: hints for a device, and its type. */
const IGNORED_STATE_KEYS = new Set(['Type', 'SM', 'FL', 'TK', 'HT', 'RI', 'OPM', 'BG', 'BG2', 'UCR', 'UCR2']);

/** A tiling pattern of more tiles than this is refused: it would take a time nobody waits for. */
const MAX_TILES = 200000;

/** How many steps the colours of an axial or radial gradient are worked out in. */
const GRADIENT_STEPS = 1024;

const numberOf = (object, fallback) => (object instanceof PDFNumber ? object.asNumber() : fallback);
const textOf = (object) => (object instanceof PDFName ? object.decodeText() : undefined);

/** A rectangle of pixels that is being painted: the page, a band of it, or a transparency group. */
class Surface {
  /**
   * @param {number} x0  The left edge, in device pixels.
   * @param {number} y0  The top edge.
   * @param {number} width
   * @param {number} height
   * @param {boolean} opaque  The page is opaque, and starts as bare paper. A group is not, and starts with nothing in it.
   */
  constructor(x0, y0, width, height, opaque) {
    this.x0 = x0;
    this.y0 = y0;
    this.width = width;
    this.height = height;
    /** Four inks per pixel, 0 to 255. */
    this.ink = new Uint8Array(width * height * 4);
    /** How much each pixel holds, 0 to 255; null for an opaque surface. */
    this.alpha = opaque ? null : new Uint8Array(width * height);
  }
}

// Scratch arrays of compositePixel, kept so that painting a pixel makes no new array.
const BACKDROP = [0, 0, 0, 0];
const BLENDED = [0, 0, 0, 0];
const MIXED = [0, 0, 0, 0];

/**
 * Paints one colour onto one pixel of a surface (ISO 32000-1, 11.3.3 and 11.3.6).
 * @param {Surface} surface
 * @param {number} pixel  The index of the pixel in the surface.
 * @param {ArrayLike<number>} source  Four inks, 0 to 255.
 * @param {number} alpha  How much of the source is painted, 0 to 1.
 * @param {string | null} blendMode
 */
function compositePixel(surface, pixel, source, alpha, blendMode) {
  if (alpha <= 0) return;
  const at = pixel * 4;
  const { ink } = surface;
  if (alpha >= 1 && !blendMode) {
    for (let c = 0; c < 4; c += 1) ink[at + c] = source[c] + 0.5;
    if (surface.alpha) surface.alpha[pixel] = 255;
    return;
  }
  const backdropAlpha = surface.alpha ? surface.alpha[pixel] / 255 : 1;
  const resultAlpha = alpha + backdropAlpha * (1 - alpha);
  const share = alpha / resultAlpha;
  let colour = source;
  if (blendMode && backdropAlpha > 0) {
    // The blend counts only as far as there is a backdrop to blend with.
    for (let c = 0; c < 4; c += 1) BACKDROP[c] = ink[at + c];
    blendCmyk(blendMode, BACKDROP, source, BLENDED);
    for (let c = 0; c < 4; c += 1) MIXED[c] = (1 - backdropAlpha) * source[c] + backdropAlpha * BLENDED[c];
    colour = MIXED;
  }
  for (let c = 0; c < 4; c += 1) ink[at + c] = ink[at + c] + share * (colour[c] - ink[at + c]) + 0.5;
  if (surface.alpha) surface.alpha[pixel] = resultAlpha * 255 + 0.5;
}

/**
 * @param {Matrix} matrix
 * @returns {GraphicsState} The state a page starts with: black, a line of width 1, nothing transparent, nothing clipped.
 */
/** Each number as a 32-bit float, the precision Ghostscript keeps its matrices in. */
const single = (matrix) => matrix.map(Math.fround);

function initialState(matrix) {
  return {
    matrix,
    fill: { ink: [0, 0, 0, 255], space: null, pattern: null },
    stroke: { ink: [0, 0, 0, 255], space: null, pattern: null },
    lineWidth: 1,
    strokeAdjust: true,
    cap: 0,
    join: 0,
    miter: 10,
    dash: [],
    phase: 0,
    fillAlpha: 1,
    strokeAlpha: 1,
    blendMode: null,
    softMask: null,
    clip: null,
    font: null,
    fontSize: 0,
    characterSpacing: 0,
    wordSpacing: 0,
    horizontalScale: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
  };
}

/** @param {GraphicsState} state @returns {GraphicsState} A copy that can change without changing the first. */
const copyState = (state) => ({ ...state, fill: { ...state.fill }, stroke: { ...state.stroke } });

/**
 * @param {number[]} bbox  [left, bottom, right, top].
 * @returns {import('./geom.js').PathSegment[]} The box as a closed path.
 */
const boxPath = (bbox) => [['m', bbox[0], bbox[1]], ['l', bbox[2], bbox[1]], ['l', bbox[2], bbox[3]], ['l', bbox[0], bbox[3]], ['h']];

/**
 * @param {ArrayLike<number>} ink  Four inks, 0 to 255.
 * @returns {number} How light the colour is, 0 to 1: the luminosity of the red, green and blue the inks leave.
 */
function luminosityOf(ink) {
  const black = ink[3] / 255;
  const red = 1 - Math.min(1, ink[0] / 255 + black);
  const green = 1 - Math.min(1, ink[1] / 255 + black);
  const blue = 1 - Math.min(1, ink[2] / 255 + black);
  return 0.3 * red + 0.59 * green + 0.11 * blue;
}

/** The sizes, in pixels per em, between which glyphs are fitted to the grid; outside them the exact outline is drawn. */
const MIN_HINTED_SIZE = 4;
const MAX_HINTED_SIZE = 1000;

/**
 * The whole pixel a glyph origin is put on. Ghostscript holds positions in 1/256 of a pixel, and rounds them to the nearest
 * of those first: an origin at 206.49999 is at 206.5, and goes to 207.
 * @param {number} position
 * @returns {number}
 */
export function wholePixel(position) {
  return Math.round(Math.round(position * 256) / 256);
}

/** Draws one page. Make one, then ask for the rows wanted. */
export class Renderer {
  /**
   * @param {import('pdf-lib').PDFDocument} document
   * @param {number} pageIndex  From 0.
   * @param {number} dpi
   * @throws {RasterError} When the page itself is one the engine does not draw.
   */
  constructor(document, pageIndex, dpi) {
    this.context = document.context;
    /** The page number, from 1, for the refusals. */
    this.pageNumber = pageIndex + 1;
    const page = document.getPage(pageIndex);
    this.page = page;
    const media = page.getMediaBox();
    const crop = page.getCropBox();
    if (crop.x !== media.x || crop.y !== media.y || crop.width !== media.width || crop.height !== media.height) this.fail('a CropBox that differs from the MediaBox');
    const scale = Math.fround(dpi / 72) * numberOf(page.node.lookup(name('UserUnit')), 1);
    let width = Math.round(media.width * scale);
    let height = Math.round(media.height * scale);
    // PDF counts y upwards and pixels count rows downwards. The page is turned over about its height in whole pixels, as Ghostscript does.
    let matrix = [scale, 0, 0, -scale, -media.x * scale, height + media.y * scale];
    const rotation = ((page.getRotation().angle % 360) + 360) % 360;
    if (rotation === 90) {
      matrix = multiply(matrix, [0, 1, -1, 0, height, 0]);
      [width, height] = [height, width];
    } else if (rotation === 180) {
      matrix = multiply(matrix, [-1, 0, 0, -1, width, height]);
    } else if (rotation === 270) {
      matrix = multiply(matrix, [0, -1, 1, 0, 0, width]);
      [width, height] = [height, width];
    } else if (rotation !== 0) {
      this.fail(`/Rotate ${rotation}`);
    }
    /** The size of the page in pixels. */
    this.width = width;
    this.height = height;
    /** Default user space to device pixels. */
    this.pageMatrix = matrix;
    /** What is painted on: made by renderRows, so that a page drawn in bands is never held whole. @type {Surface | null} */
    this.surface = null;
    this.state = initialState(matrix);
    /** The states that q saved and Q has not yet restored. @type {GraphicsState[]} */
    this.stack = [];
    // What is costly to read is read once for the page: the same image, font or form is often drawn many times, and once per band.
    this.cache = { image: new Map(), font: new Map(), operations: new Map(), needsGroup: new Map() };
    /** @type {import('./colour.js').Environment} */
    this.environment = { context: this.context, fail: (feature) => this.fail(feature) };
    /** The outlines of the text shown with a clipping render mode, until ET makes them the clip. @type {Polygon[] | null} */
    this.textClip = null;
    /** Why each font that could not be fitted to the grid is drawn from its exact outline. @type {string[]} */
    this.hintingFallbacks = [];
    /** True inside a Type 3 glyph that gives no colour of its own (d1): its colour operators are ignored. */
    this.colourLocked = false;
    /** True while a Type 3 glyph is drawn: its shapes are text, and are smoothed. */
    this.inType3Glyph = false;
    /** The cells of the Type 3 glyph being drawn as a mask (d1), or null. @type {GlyphCells | null} */
    this.glyphCells = null;
    this.resetPageFlags();
  }

  /**
   * Starts the page's two flags over. Both are read from the content from its start, so a band gives what the whole page gives.
   * softMaskUsed: something was painted under a soft mask. edgesOutward: after that, text was shown that is not opaque.
   * From then on Ghostscript draws every image to the outer edge of the pixels it touches, not by the pixel centres.
   */
  resetPageFlags() {
    this.softMaskUsed = false;
    this.edgesOutward = false;
  }

  /**
   * Refuses the page.
   * @param {string} feature  What is not supported.
   * @returns {never}
   */
  fail(feature) {
    throw new RasterError(feature, this.pageNumber);
  }

  /**
   * @param {import('pdf-lib').PDFObject} spec
   * @param {PDFDict | undefined} [resources]
   * @returns {import('./colour.js').ColourSpace}
   */
  colourSpace(spec, resources = this.resources) {
    return resolveColourSpace(spec, resources, this.environment);
  }

  /**
   * @param {PDFRawStream} stream  A form, a tiling pattern or a glyph of a Type 3 font.
   * @returns {import('./lexer.js').Operation[]} Its content, read once.
   */
  operationsOf(stream) {
    let operations = this.cache.operations.get(stream);
    if (!operations) {
      operations = [...parseContent(decodeStream(stream).bytes)];
      this.cache.operations.set(stream, operations);
    }
    return operations;
  }

  /**
   * @param {import('pdf-lib').PDFObject | undefined} array
   * @returns {number[] | undefined} The numbers of a PDF array; undefined when it is not an array.
   */
  numbersOf(array) {
    return array instanceof PDFArray ? array.asArray().map((item) => this.context.lookup(item).asNumber()) : undefined;
  }

  /**
   * Draws some rows of the page. The whole content of the page is read each time; what falls outside the rows is clipped away.
   * @param {number} top  The first row, from 0.
   * @param {number} rows  How many rows.
   * @returns {Uint8Array} The pixels: this.width * rows * 4 bytes, rows from the top, four inks per pixel, 255 for full ink.
   * @throws {RasterError} When the page holds something the engine does not draw.
   */
  renderRows(top, rows) {
    this.surface = new Surface(0, top, this.width, rows, true);
    this.state = initialState(this.pageMatrix);
    this.stack = [];
    this.textClip = null;
    this.colourLocked = false;
    this.resetPageFlags();
    try {
      this.run(parseContent(pageContent(this.page)), pageResources(this.page), this.pageMatrix);
    } catch (error) {
      if (error instanceof RasterError) {
        // The parts that do not know their page leave it out.
        error.page ??= this.pageNumber;
        throw error;
      }
      throw new RasterError(error.message, this.pageNumber, { cause: error, unexpected: true });
    }
    return this.surface.ink;
  }

  /**
   * Draws the page band by band, from the top.
   * @param {number} rows  How many rows a band has; the last may have fewer.
   * @returns {Generator<Uint8Array>} The pixels of each band, as renderRows gives them.
   */
  * renderBands(rows) {
    for (let top = 0; top < this.height; top += rows) yield this.renderRows(top, Math.min(rows, this.height - top));
  }

  // ---------- The clip, and painting through a mask

  /** @returns {{x0: number, y0: number, x1: number, y1: number}} The box nothing is painted outside of: the clip, within the surface. */
  clipBox() {
    const { clip } = this.state;
    const surface = this.surface;
    const box = { x0: surface.x0, y0: surface.y0, x1: surface.x0 + surface.width, y1: surface.y0 + surface.height };
    if (!clip) return box;
    return {
      x0: Math.max(clip.x0, box.x0),
      y0: Math.max(clip.y0, box.y0),
      x1: Math.min(clip.x0 + clip.width, box.x1),
      y1: Math.min(clip.y0 + clip.height, box.y1),
    };
  }

  /**
   * Makes the clip smaller: what is inside both the clip there is and the mask.
   * @param {Mask | null} mask  null clips everything away.
   */
  intersectClip(mask) {
    const current = this.state.clip;
    if (!mask) {
      this.state.clip = { x0: 0, y0: 0, width: 0, height: 0, data: null };
      return;
    }
    if (!current) {
      this.state.clip = mask;
      return;
    }
    const x0 = Math.max(current.x0, mask.x0);
    const y0 = Math.max(current.y0, mask.y0);
    const x1 = Math.min(current.x0 + current.width, mask.x0 + mask.width);
    const y1 = Math.min(current.y0 + current.height, mask.y0 + mask.height);
    if (x1 <= x0 || y1 <= y0) {
      this.state.clip = { x0, y0, width: 0, height: 0, data: null };
      return;
    }
    const width = x1 - x0;
    const height = y1 - y0;
    if (!current.data && !mask.data) {
      this.state.clip = { x0, y0, width, height, data: null };
      return;
    }
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y += 1) {
      const currentRow = (y + y0 - current.y0) * current.width + x0 - current.x0;
      const maskRow = (y + y0 - mask.y0) * mask.width + x0 - mask.x0;
      for (let x = 0; x < width; x += 1) {
        const a = current.data ? current.data[currentRow + x] : 255;
        const b = mask.data ? mask.data[maskRow + x] : 255;
        if (a === 255) data[y * width + x] = b;
        else if (b === 255) data[y * width + x] = a;
        else data[y * width + x] = (a * b + 127) / 255;
      }
    }
    this.state.clip = { x0, y0, width, height, data };
  }

  /**
   * Clips to a rectangle with level and upright sides, which needs no coverage data: every pixel it touches is kept whole.
   * @param {Polygon[]} polygons  In device pixels.
   * @returns {boolean} False when the polygons are not such a rectangle; nothing is clipped then.
   */
  clipToRectangle(polygons) {
    const rectangle = asRectangle(snapToFixed(polygons));
    if (!rectangle) return false;
    const box = this.clipBox();
    const [left, right] = coverSpan(rectangle.x0, rectangle.x1);
    const [top, bottom] = coverSpan(rectangle.y0, rectangle.y1);
    const x0 = Math.max(box.x0, left);
    const x1 = Math.min(box.x1, right);
    const y0 = Math.max(box.y0, top);
    const y1 = Math.min(box.y1, bottom);
    this.intersectClip(x1 > x0 && y1 > y0 ? { x0, y0, width: x1 - x0, height: y1 - y0, data: null } : null);
    return true;
  }

  /**
   * Paints a source through a mask, the clip and the soft mask, with the blend mode of the state.
   * @param {Mask | null} mask
   * @param {Source} source
   * @param {number} [alpha]  The constant alpha; that of fills unless given.
   */
  paint(mask, source, alpha = this.state.fillAlpha) {
    if (!mask) return;
    const surface = this.surface;
    const { clip, softMask, blendMode } = this.state;
    const box = this.clipBox();
    const x0 = Math.max(mask.x0, box.x0);
    const y0 = Math.max(mask.y0, box.y0);
    const x1 = Math.min(mask.x0 + mask.width, box.x1);
    const y1 = Math.min(mask.y0 + mask.height, box.y1);
    if (x1 <= x0 || y1 <= y0) return;
    const shaded = [0, 0, 0, 0, 1];
    const { solid } = source;
    const clipData = clip && clip.data;
    // The common case, an opaque colour with nothing in its way, writes the ink straight in.
    const direct = solid && !blendMode && !softMask && !clipData && alpha >= 1;
    for (let y = y0; y < y1; y += 1) {
      const maskRow = (y - mask.y0) * mask.width - mask.x0;
      const surfaceRow = (y - surface.y0) * surface.width - surface.x0;
      for (let x = x0; x < x1; x += 1) {
        const coverage = mask.data ? mask.data[maskRow + x] : 255;
        if (!coverage) continue;
        if (direct && coverage === 255) {
          const at = (surfaceRow + x) * 4;
          for (let c = 0; c < 4; c += 1) surface.ink[at + c] = solid[c] + 0.5;
          if (surface.alpha) surface.alpha[surfaceRow + x] = 255;
          continue;
        }
        let pixelAlpha = coverage === 255 ? alpha : (coverage / 255) * alpha;
        if (clipData) {
          const clipped = clipData[(y - clip.y0) * clip.width + (x - clip.x0)];
          if (!clipped) continue;
          if (clipped !== 255) pixelAlpha *= clipped / 255;
        }
        if (softMask) {
          pixelAlpha *= softMaskAt(softMask, x, y);
          if (pixelAlpha <= 0) continue;
        }
        let colour = solid;
        if (!solid) {
          shaded[4] = 1;
          source.shade(x, y, shaded);
          if (shaded[4] <= 0) continue;
          pixelAlpha *= shaded[4];
          colour = shaded;
        }
        compositePixel(surface, surfaceRow + x, colour, pixelAlpha, blendMode);
      }
    }
  }

  // ---------- Paths

  /**
   * Fills the current path.
   * @param {boolean} evenOdd
   */
  fillPath(evenOdd) {
    const polygons = flatten(this.path, this.state.matrix, !this.inType3Glyph);
    if (this.glyphCells) {
      this.glyphCells.add(polygons, evenOdd, this.clipBox());
      return;
    }
    // The shapes of a Type 3 glyph are text and are smoothed. Every other shape is not.
    this.paintPolygons(polygons, evenOdd, this.state.fill, this.inType3Glyph ? 'fine' : 'cover');
  }

  /** Strokes the current path. */
  strokePath() {
    if (this.glyphCells) {
      this.glyphCells.add(this.strokeOutline(flatten(this.path, IDENTITY), this.state.matrix), false, this.clipBox());
      return;
    }
    const { matrix, lineWidth } = this.state;
    // The steps of a curve are counted on the device, with the line width in pixels.
    const deviceWidth = lineWidth * Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    const polygons = flatten(this.path, IDENTITY, this.inType3Glyph ? false : { measure: matrix, width: deviceWidth });
    this.paintPolygons(this.strokeOutline(polygons, matrix), false, this.state.stroke, 'cover', this.state.strokeAlpha);
  }

  /**
   * Makes the current path the clip, within the clip there is.
   * @param {boolean} evenOdd
   */
  clipToPath(evenOdd) {
    const polygons = flatten(this.path, this.state.matrix, !this.inType3Glyph);
    if (this.clipToRectangle(polygons)) return;
    this.intersectClip(polygons.length ? coverPolygons(polygons, evenOdd, this.clipBox()) : null);
  }

  /**
   * @param {Polygon[]} userPolygons  A path in user space.
   * @param {Matrix} matrix  User space to device.
   * @returns {Polygon[]} The outline of its stroke with the line of the state, in device pixels.
   */
  strokeOutline(userPolygons, matrix) {
    const { lineWidth, cap, join, miter, dash, phase, strokeAdjust } = this.state;
    return strokePolygons(userPolygons, matrix, { width: lineWidth, cap, join, miter, dash, phase, adjust: strokeAdjust });
  }

  /**
   * Fills polygons with a colour or a pattern.
   * @param {Polygon[]} polygons  In device pixels.
   * @param {boolean} evenOdd
   * @param {Paint} paint
   * @param {'cover' | 'touch' | 'coverage' | 'fine'} mode  How the edge is drawn: 'cover' is coverPolygons; see also fillPolygons, and fillPolygonsFine for 'fine'.
   * @param {number} [alpha]  The constant alpha; that of fills unless given.
   */
  paintPolygons(polygons, evenOdd, paint, mode, alpha = this.state.fillAlpha) {
    if (!polygons.length) return;
    let mask;
    const spanOf = mode === 'cover' ? coverSpan : touchSpan;
    const rectangle = mode === 'cover' ? asRectangle(snapToFixed(polygons)) : mode === 'touch' ? asRectangle(snapToPixels(polygons)) : null;
    if (rectangle) {
      // A rectangle needs no scanline: the pixels it touches are a rectangle too.
      const box = this.clipBox();
      const [left, right] = spanOf(rectangle.x0, rectangle.x1);
      const [top, bottom] = spanOf(rectangle.y0, rectangle.y1);
      const x0 = Math.max(box.x0, left);
      const x1 = Math.min(box.x1, right);
      const y0 = Math.max(box.y0, top);
      const y1 = Math.min(box.y1, bottom);
      mask = x1 > x0 && y1 > y0 ? { x0, y0, width: x1 - x0, height: y1 - y0, data: null } : null;
    } else if (mode === 'cover') {
      mask = coverPolygons(polygons, evenOdd, this.clipBox());
    } else if (mode === 'fine') {
      mask = fillPolygonsFine(polygons, evenOdd, this.clipBox());
    } else {
      mask = fillPolygons(polygons, evenOdd, this.clipBox(), mode);
    }
    this.paintMask(mask, paint, alpha);
  }

  /**
   * Paints a colour or a pattern through a mask.
   * @param {Mask | null} mask
   * @param {Paint} paint
   * @param {number} alpha
   */
  paintMask(mask, paint, alpha) {
    if (!mask) return;
    if (paint.pattern) this.paintPattern(mask, paint, alpha);
    else this.paint(mask, { solid: paint.ink }, alpha);
  }

  // ---------- Colour

  /**
   * @param {'fill' | 'stroke'} which
   * @param {import('./colour.js').ColourSpace} space
   * @param {number[]} values  The components of the colour.
   */
  setColour(which, space, values) {
    this.state[which] = { space, ink: space.toCmyk(values), pattern: null };
  }

  /**
   * @param {import('./colour.js').ColourSpace} space
   * @returns {Paint} The colour a space starts with (8.6.8): black, or the full tint, or the first entry of a palette.
   */
  initialColour(space) {
    if (space.kind === 'pattern') return { space, ink: [0, 0, 0, 0], pattern: null };
    let values = new Array(space.components).fill(0);
    if (space.kind === 'cmyk') values = [0, 0, 0, 1];
    else if (space.kind === 'tint') values = new Array(space.components).fill(1);
    return { space, ink: space.toCmyk(values), pattern: null };
  }

  /**
   * sc, scn, SC and SCN: a colour in the current space, or a pattern by its name.
   * @param {'fill' | 'stroke'} which
   * @param {import('./lexer.js').Operand[]} operands
   */
  setColourInCurrentSpace(which, operands) {
    const deviceSpace = { 4: 'DeviceCMYK', 3: 'DeviceRGB' }[operands.length] ?? 'DeviceGray';
    const space = this.state[which].space ?? this.colourSpace(name(deviceSpace));
    if (space.kind !== 'pattern') {
      this.setColour(which, space, operands);
      return;
    }
    const last = operands[operands.length - 1];
    if (!(last && last.name !== undefined)) this.fail('Pattern colour without a pattern name');
    const patterns = this.resources.lookup(name('Pattern'));
    const pattern = patterns instanceof PDFDict ? patterns.lookup(name(last.name)) : undefined;
    if (!pattern) this.fail(`pattern /${last.name} missing from the resources`);
    const dict = pattern instanceof PDFRawStream ? pattern.dict : pattern;
    if (numberOf(dict.lookup(name('PatternType')), 0) === 1 && numberOf(dict.lookup(name('PaintType')), 1) !== 1) this.fail('uncoloured tiling pattern (PaintType 2)');
    this.state[which] = { space, ink: [0, 0, 0, 0], pattern, streamMatrix: this.streamMatrix };
  }

  // ---------- The content stream

  /**
   * Runs a content stream: the page's, a form's, a pattern tile's or a Type 3 glyph's.
   * @param {Iterable<import('./lexer.js').Operation>} operations
   * @param {PDFDict | undefined} resources  What its names are looked up in.
   * @param {Matrix} streamMatrix  The matrix at its start, which the patterns chosen in it are placed by.
   */
  run(operations, resources, streamMatrix) {
    const outerResources = this.resources;
    const outerStreamMatrix = this.streamMatrix;
    this.resources = resources;
    this.streamMatrix = streamMatrix;
    const stackDepth = this.stack.length;
    let path = [];
    this.path = path;
    // W and W* take effect when the path they follow is ended, painted or not.
    let pendingClip = null;
    let currentX = 0;
    let currentY = 0;
    let textMatrix = IDENTITY;
    let lineMatrix = IDENTITY;
    const state = () => this.state;
    const endPath = () => {
      if (pendingClip !== null) {
        this.path = path;
        this.clipToPath(pendingClip === 'evenOdd');
        pendingClip = null;
      }
      path = [];
      this.path = path;
    };
    const setDeviceColour = (which, space, values) => {
      if (!this.colourLocked) this.setColour(which, this.colourSpace(name(space)), values);
    };
    const nextLine = () => {
      lineMatrix = multiply([1, 0, 0, 1, 0, -state().leading], lineMatrix);
      textMatrix = lineMatrix;
    };
    for (const { op, args, dict, data } of operations) {
      this.path = path;
      if (PAINTING_OPERATORS.has(op) && this.state.softMask) this.softMaskUsed = true;
      switch (op) {
        // The graphics state
        case 'q': this.stack.push(copyState(this.state)); break;
        case 'Q': if (this.stack.length > stackDepth) this.state = this.stack.pop(); break;
        case 'cm': this.state.matrix = single(multiply(args.map(Math.fround), this.state.matrix)); break;
        case 'w': state().lineWidth = args[0]; break;
        case 'J': state().cap = args[0]; break;
        case 'j': state().join = args[0]; break;
        case 'M': state().miter = args[0]; break;
        case 'd':
          state().dash = args[0].filter((value) => typeof value === 'number');
          state().phase = args[1];
          break;
        case 'gs': this.setExtGState(args[0].name); break;
        // What changes no pixel: rendering intent, flatness, compatibility sections, marked content.
        case 'ri': case 'i': case 'BX': case 'EX': case 'MP': case 'DP': case 'BMC': case 'EMC': break;
        case 'BDC': if (args[0]?.name === 'OC') this.fail('optional content (BDC /OC)'); break;
        // Paths
        case 'm': path.push(['m', args[0], args[1]]); currentX = args[0]; currentY = args[1]; break;
        case 'l': path.push(['l', args[0], args[1]]); currentX = args[0]; currentY = args[1]; break;
        case 'c': path.push(['c', ...args]); currentX = args[4]; currentY = args[5]; break;
        case 'v': path.push(['c', currentX, currentY, args[0], args[1], args[2], args[3]]); currentX = args[2]; currentY = args[3]; break;
        case 'y': path.push(['c', args[0], args[1], args[2], args[3], args[2], args[3]]); currentX = args[2]; currentY = args[3]; break;
        case 'h': path.push(['h']); break;
        case 're': {
          const [x, y, width, height] = args;
          path.push(['m', x, y], ['l', x + width, y], ['l', x + width, y + height], ['l', x, y + height], ['h']);
          currentX = x;
          currentY = y;
          break;
        }
        case 'S': this.strokePath(); endPath(); break;
        case 's': path.push(['h']); this.strokePath(); endPath(); break;
        case 'f': case 'F': this.fillPath(false); endPath(); break;
        case 'f*': this.fillPath(true); endPath(); break;
        case 'B': this.fillPath(false); this.strokePath(); endPath(); break;
        case 'B*': this.fillPath(true); this.strokePath(); endPath(); break;
        case 'b': path.push(['h']); this.fillPath(false); this.strokePath(); endPath(); break;
        case 'b*': path.push(['h']); this.fillPath(true); this.strokePath(); endPath(); break;
        case 'n': endPath(); break;
        case 'W': pendingClip = 'nonzero'; break;
        case 'W*': pendingClip = 'evenOdd'; break;
        // Colour
        case 'g': setDeviceColour('fill', 'DeviceGray', args); break;
        case 'G': setDeviceColour('stroke', 'DeviceGray', args); break;
        case 'rg': setDeviceColour('fill', 'DeviceRGB', args); break;
        case 'RG': setDeviceColour('stroke', 'DeviceRGB', args); break;
        case 'k': setDeviceColour('fill', 'DeviceCMYK', args); break;
        case 'K': setDeviceColour('stroke', 'DeviceCMYK', args); break;
        case 'cs': case 'CS':
          if (!this.colourLocked) this.state[op === 'cs' ? 'fill' : 'stroke'] = this.initialColour(this.colourSpace(name(args[0].name)));
          break;
        case 'sc': case 'scn': case 'SC': case 'SCN':
          if (!this.colourLocked) this.setColourInCurrentSpace(op[0] === 's' ? 'fill' : 'stroke', args);
          break;
        // Text
        case 'BT': textMatrix = IDENTITY; lineMatrix = IDENTITY; break;
        case 'ET': this.applyTextClip(); break;
        case 'Tc': state().characterSpacing = args[0]; break;
        case 'Tw': state().wordSpacing = args[0]; break;
        case 'Tz': state().horizontalScale = args[0] / 100; break;
        case 'TL': state().leading = args[0]; break;
        case 'Tr':
          if (args[0] < 0 || args[0] > 7) this.fail(`text render mode ${args[0]}`);
          state().renderMode = args[0];
          break;
        case 'Ts': state().rise = args[0]; break;
        case 'Tf': state().font = this.fontNamed(args[0].name); state().fontSize = args[1]; break;
        case 'Td': lineMatrix = multiply([1, 0, 0, 1, args[0], args[1]], lineMatrix); textMatrix = lineMatrix; break;
        case 'TD': state().leading = -args[1]; lineMatrix = multiply([1, 0, 0, 1, args[0], args[1]], lineMatrix); textMatrix = lineMatrix; break;
        case 'Tm': textMatrix = args.slice(0, 6); lineMatrix = textMatrix; break;
        case 'T*': nextLine(); break;
        case 'Tj': textMatrix = this.showText(args[0], textMatrix); break;
        case "'": nextLine(); textMatrix = this.showText(args[0], textMatrix); break;
        case '"':
          state().wordSpacing = args[0];
          state().characterSpacing = args[1];
          nextLine();
          textMatrix = this.showText(args[2], textMatrix);
          break;
        case 'TJ':
          for (const item of args[0]) {
            // A number moves the next glyph back by that many thousandths of the font size.
            if (typeof item === 'number') textMatrix = multiply([1, 0, 0, 1, (-item / 1000) * state().fontSize * state().horizontalScale, 0], textMatrix);
            else textMatrix = this.showText(item, textMatrix);
          }
          break;
        // A Type 3 glyph says its width first. With d1 it takes the colour of the text, and may set none itself.
        case 'd0': break;
        case 'd1': this.colourLocked = true; break;
        // Shadings, forms and images
        case 'sh': this.paintShading(args[0].name); break;
        case 'Do': this.drawXObject(args[0].name); break;
        case 'BI': this.paintImage(decodeImage(this.environment, inlineImageStream(this.context, dict, data), this.resources)); break;
        default: this.fail(`operator ${op}`);
      }
    }
    while (this.stack.length > stackDepth) this.state = this.stack.pop();
    this.resources = outerResources;
    this.streamMatrix = outerStreamMatrix;
  }

  // ---------- Graphics state dictionaries and soft masks

  /**
   * The gs operator: takes the values of a graphics state dictionary into the state. A key that would change the
   * pixels in a way the engine does not draw is refused.
   * @param {string} stateName
   */
  setExtGState(stateName) {
    const states = this.resources.lookup(name('ExtGState'));
    const dict = states instanceof PDFDict ? states.lookup(name(stateName)) : undefined;
    if (!(dict instanceof PDFDict)) this.fail(`graphics state /${stateName} missing from the resources`);
    const { state } = this;
    for (const [keyName, reference] of dict.entries()) {
      const key = keyName.decodeText();
      const value = this.context.lookup(reference);
      if (key === 'ca') state.fillAlpha = numberOf(value, 1);
      else if (key === 'CA') state.strokeAlpha = numberOf(value, 1);
      else if (key === 'LW') state.lineWidth = numberOf(value, 1);
      else if (key === 'SA') state.strokeAdjust = value === PDFBool.True;
      else if (key === 'LC') state.cap = numberOf(value, 0);
      else if (key === 'LJ') state.join = numberOf(value, 0);
      else if (key === 'ML') state.miter = numberOf(value, 10);
      else if (key === 'D') {
        const [dash, phase] = value.asArray();
        state.dash = this.numbersOf(this.context.lookup(dash));
        state.phase = numberOf(this.context.lookup(phase), 0);
      } else if (key === 'BM') {
        const mode = textOf(value instanceof PDFArray ? this.context.lookup(value.get(0)) : value);
        if (mode === 'Normal' || mode === 'Compatible') state.blendMode = null;
        else if (BLEND_MODES.has(mode)) state.blendMode = mode;
        else this.fail(`blend mode ${mode}`);
      } else if (key === 'SMask') {
        state.softMask = value instanceof PDFDict ? this.buildSoftMask(value) : null;
      } else if (key === 'OP' || key === 'op') {
        if (value === PDFBool.True) this.fail('overprint');
      } else if (key === 'AIS') {
        if (value === PDFBool.True) this.fail('alpha is shape (AIS)');
      } else if (key === 'TR' || key === 'TR2') {
        if (textOf(value) !== 'Identity' && textOf(value) !== 'Default') this.fail('transfer function');
      } else if (!IGNORED_STATE_KEYS.has(key)) {
        this.fail(`graphics state key ${key}`);
      }
    }
  }

  /**
   * Draws the group of a soft mask and reads it as a mask (ISO 32000-1, 11.6.5.2): by its alpha, or by how light it is.
   * @param {PDFDict} dict  The soft mask dictionary.
   * @returns {SoftMask}
   */
  buildSoftMask(dict) {
    const type = textOf(dict.lookup(name('S')));
    const form = this.context.lookup(dict.get(name('G')));
    const surface = this.renderGroup(form, this.formDeviceBox(form));
    const backdrop = this.numbersOf(dict.lookup(name('BC')));
    const transfer = dict.lookup(name('TR'));
    const transferFunction = transfer && !(transfer instanceof PDFName) ? makeFunction(transfer) : null;
    // Where the group painted nothing, a luminosity mask has the lightness of its backdrop colour: black unless it gives one.
    let backdropLuminosity = 0;
    if (type === 'Luminosity' && backdrop) {
      const groupSpace = form.dict.lookup(name('Group'))?.lookup(name('CS'));
      backdropLuminosity = luminosityOf(this.colourSpace(groupSpace ?? name('DeviceGray')).toCmyk(backdrop));
    }
    const data = new Uint8Array(surface.width * surface.height);
    for (let i = 0; i < data.length; i += 1) {
      const alpha = surface.alpha[i] / 255;
      let value;
      if (type === 'Alpha') value = alpha;
      else value = alpha * luminosityOf([surface.ink[i * 4], surface.ink[i * 4 + 1], surface.ink[i * 4 + 2], surface.ink[i * 4 + 3]]) + (1 - alpha) * backdropLuminosity;
      if (transferFunction) value = transferFunction([value])[0];
      data[i] = Math.round(Math.min(1, Math.max(0, value)) * 255);
    }
    let outside = type === 'Alpha' ? 0 : backdropLuminosity;
    if (transferFunction) outside = transferFunction([outside])[0];
    return { x0: surface.x0, y0: surface.y0, width: surface.width, height: surface.height, data, outside };
  }

  // ---------- Forms and transparency groups

  /**
   * @param {PDFRawStream} form
   * @returns {{x0: number, y0: number, x1: number, y1: number}} The pixels the form can paint: its BBox on the device, within the clip.
   */
  formDeviceBox(form) {
    const bbox = this.numbersOf(form.dict.lookup(name('BBox'))) ?? [0, 0, 0, 0];
    const formMatrix = this.numbersOf(form.dict.lookup(name('Matrix'))) ?? IDENTITY;
    const matrix = multiply(formMatrix, this.state.matrix);
    const corners = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map(([x, y]) => apply(matrix, x, y));
    const box = this.clipBox();
    return {
      x0: Math.max(box.x0, Math.floor(Math.min(...corners.map((corner) => corner[0])))),
      y0: Math.max(box.y0, Math.floor(Math.min(...corners.map((corner) => corner[1])))),
      x1: Math.min(box.x1, Math.ceil(Math.max(...corners.map((corner) => corner[0])))),
      y1: Math.min(box.y1, Math.ceil(Math.max(...corners.map((corner) => corner[1])))),
    };
  }

  /**
   * Draws a form on a surface of its own that starts empty: an isolated transparency group.
   * @param {PDFRawStream} form
   * @param {{x0: number, y0: number, x1: number, y1: number}} box  The pixels of the surface.
   * @returns {Surface}
   */
  renderGroup(form, box) {
    const width = box.x1 - box.x0;
    const height = box.y1 - box.y0;
    const surface = new Surface(box.x0, box.y0, Math.max(0, width), Math.max(0, height), false);
    if (width <= 0 || height <= 0) return surface;
    const outer = { surface: this.surface, state: this.state, stack: this.stack, path: this.path, colourLocked: this.colourLocked };
    this.surface = surface;
    // Inside a group everything starts opaque and unmasked: the alpha, blend mode and soft mask of the state apply to the group as a whole.
    this.state = copyState(this.state);
    Object.assign(this.state, { fillAlpha: 1, strokeAlpha: 1, blendMode: null, softMask: null, clip: { x0: box.x0, y0: box.y0, width, height, data: null } });
    this.stack = [];
    this.runForm(form);
    Object.assign(this, outer);
    return surface;
  }

  /**
   * Runs the content of a form in the state there is: its matrix applied, clipped to its BBox.
   * @param {PDFRawStream} form
   */
  runForm(form) {
    const { dict } = form;
    const formMatrix = this.numbersOf(dict.lookup(name('Matrix'))) ?? IDENTITY;
    const bbox = this.numbersOf(dict.lookup(name('BBox')));
    this.state.matrix = multiply(formMatrix, this.state.matrix);
    if (bbox) {
      const polygons = flatten(boxPath(bbox), this.state.matrix);
      if (!this.clipToRectangle(polygons)) this.intersectClip(coverPolygons(polygons, false, this.clipBox()));
    }
    this.run(this.operationsOf(form), dict.lookup(name('Resources')) ?? this.resources, this.state.matrix);
  }

  /**
   * Says whether a transparency group must be drawn apart and then painted as one, or may be drawn straight onto
   * what is under it. Only a blend mode or a soft mask inside it, at any depth, makes the two differ.
   * @param {PDFRawStream} form
   * @param {Set<PDFRawStream>} [visiting]  The forms on the way here, so that a form inside itself ends.
   * @returns {boolean}
   */
  groupMatters(form, visiting = new Set()) {
    if (this.cache.needsGroup.has(form)) return this.cache.needsGroup.get(form);
    if (visiting.has(form)) return false;
    visiting.add(form);
    const resources = form.dict.lookup(name('Resources'));
    let matters = false;
    if (resources instanceof PDFDict) {
      const states = resources.lookup(name('ExtGState'));
      if (states instanceof PDFDict) {
        for (const [, reference] of states.entries()) {
          const state = this.context.lookup(reference);
          if (!(state instanceof PDFDict)) continue;
          const blend = state.lookup(name('BM'));
          const mode = textOf(blend instanceof PDFArray ? this.context.lookup(blend.get(0)) : blend);
          if (mode && mode !== 'Normal' && mode !== 'Compatible') matters = true;
          if (state.lookup(name('SMask')) instanceof PDFDict) matters = true;
        }
      }
      const xobjects = resources.lookup(name('XObject'));
      if (!matters && xobjects instanceof PDFDict) {
        for (const [, reference] of xobjects.entries()) {
          const inner = this.context.lookup(reference);
          if (inner instanceof PDFRawStream && textOf(inner.dict.lookup(name('Subtype'))) === 'Form' && this.groupMatters(inner, visiting)) {
            matters = true;
            break;
          }
        }
      }
    }
    this.cache.needsGroup.set(form, matters);
    return matters;
  }

  /**
   * The Do operator: an image, or a form.
   * @param {string} xobjectName
   */
  drawXObject(xobjectName) {
    const xobjects = this.resources.lookup(name('XObject'));
    const xobject = xobjects instanceof PDFDict ? xobjects.lookup(name(xobjectName)) : undefined;
    if (!(xobject instanceof PDFRawStream)) this.fail(`XObject /${xobjectName} missing from the resources`);
    const subtype = textOf(xobject.dict.lookup(name('Subtype')));
    if (subtype === 'Image') {
      let image = this.cache.image.get(xobject);
      if (!image) {
        image = decodeImage(this.environment, xobject, this.resources);
        this.cache.image.set(xobject, image);
      }
      this.paintImage(image);
      return;
    }
    if (subtype !== 'Form') this.fail(`XObject of subtype ${subtype}`);
    const group = xobject.dict.lookup(name('Group'));
    const { state } = this;
    const isTransparencyGroup = group instanceof PDFDict && textOf(group.lookup(name('S'))) === 'Transparency';
    const needsGroup = isTransparencyGroup && (state.fillAlpha < 1 || state.blendMode || state.softMask || this.groupMatters(xobject));
    if (!needsGroup) {
      const outer = { state: this.state, stack: this.stack, path: this.path };
      this.state = copyState(this.state);
      this.stack = [];
      this.runForm(xobject);
      Object.assign(this, outer);
      return;
    }
    if (group.lookup(name('K')) === PDFBool.True) this.fail('knockout group');
    if (group.lookup(name('I')) !== PDFBool.True) this.fail('non-isolated group that needs compositing');
    const box = this.formDeviceBox(xobject);
    if (box.x1 <= box.x0 || box.y1 <= box.y0) return;
    this.paintSurface(this.renderGroup(xobject, box));
  }

  /**
   * Paints a group that was drawn apart onto the surface under it, as one object.
   * @param {Surface} group
   * @param {number} [alpha]
   */
  paintSurface(group, alpha = this.state.fillAlpha) {
    const shade = (x, y, out) => {
      const pixel = (y - group.y0) * group.width + (x - group.x0);
      out[0] = group.ink[pixel * 4];
      out[1] = group.ink[pixel * 4 + 1];
      out[2] = group.ink[pixel * 4 + 2];
      out[3] = group.ink[pixel * 4 + 3];
      out[4] = group.alpha[pixel] / 255;
    };
    this.paint({ x0: group.x0, y0: group.y0, width: group.width, height: group.height, data: null }, { shade }, alpha);
  }

  // ---------- Patterns and shadings

  /**
   * Paints a mask with a pattern: a shading, or tiles.
   * @param {Mask} mask
   * @param {Paint} paint
   * @param {number} alpha
   */
  paintPattern(mask, paint, alpha) {
    const { pattern } = paint;
    const dict = pattern instanceof PDFRawStream ? pattern.dict : pattern;
    const type = numberOf(dict.lookup(name('PatternType')), 0);
    const patternMatrix = this.numbersOf(dict.lookup(name('Matrix'))) ?? IDENTITY;
    // A pattern is placed in the space of the content stream it was chosen in, not in the space of what it fills (8.7.3.1).
    const matrix = multiply(patternMatrix, paint.streamMatrix);
    if (type === 2) {
      if (dict.lookup(name('ExtGState')) instanceof PDFDict) this.fail('shading pattern with its own graphics state');
      this.paint(mask, { shade: this.makeShader(dict.lookup(name('Shading')), matrix, true) }, alpha);
      return;
    }
    if (!(pattern instanceof PDFRawStream)) this.fail('tiling pattern that is not a stream');
    const bbox = this.numbersOf(dict.lookup(name('BBox')));
    const stepX = numberOf(dict.lookup(name('XStep')), bbox[2] - bbox[0]);
    const stepY = numberOf(dict.lookup(name('YStep')), bbox[3] - bbox[1]);
    if (!(stepX !== 0 && stepY !== 0)) this.fail('tiling pattern with a zero step');
    const inverse = invert(matrix);
    if (!inverse) return;
    // The tiles that can reach the mask: its corners in pattern space give the first and last tile each way.
    const corners = [[mask.x0, mask.y0], [mask.x0 + mask.width, mask.y0], [mask.x0, mask.y0 + mask.height], [mask.x0 + mask.width, mask.y0 + mask.height]].map(([x, y]) => apply(inverse, x, y));
    const minX = Math.min(...corners.map((corner) => corner[0]));
    const maxX = Math.max(...corners.map((corner) => corner[0]));
    const minY = Math.min(...corners.map((corner) => corner[1]));
    const maxY = Math.max(...corners.map((corner) => corner[1]));
    const firstColumn = Math.floor((minX - bbox[2]) / stepX);
    const lastColumn = Math.ceil((maxX - bbox[0]) / stepX);
    const firstRow = Math.floor((minY - bbox[3]) / stepY);
    const lastRow = Math.ceil((maxY - bbox[1]) / stepY);
    const tiles = (lastColumn - firstColumn + 1) * (lastRow - firstRow + 1);
    if (tiles > MAX_TILES) this.fail(`tiling pattern with ${tiles} tiles`);
    const operations = this.operationsOf(pattern);
    const tileResources = dict.lookup(name('Resources'));
    const tilePath = boxPath(bbox);
    /** Runs the content of the tile once per tile, clipped to the mask and to the tile's own box. */
    const drawTiles = () => {
      const outer = { state: this.state, stack: this.stack, path: this.path, resources: this.resources, streamMatrix: this.streamMatrix, colourLocked: this.colourLocked };
      this.state = copyState(this.state);
      this.stack = [];
      Object.assign(this.state, { fillAlpha: 1, strokeAlpha: 1, blendMode: null, softMask: null });
      this.intersectClip(mask);
      const clippedToMask = this.state.clip;
      for (let row = firstRow; row <= lastRow; row += 1) {
        for (let column = firstColumn; column <= lastColumn; column += 1) {
          this.state = copyState(this.state);
          this.state.clip = clippedToMask;
          this.state.matrix = multiply([1, 0, 0, 1, column * stepX, row * stepY], matrix);
          this.clipToRectangle(flatten(tilePath, this.state.matrix));
          this.colourLocked = false;
          this.run(operations, tileResources, this.state.matrix);
        }
      }
      Object.assign(this, outer);
    };
    const { state } = this;
    if (!(alpha < 1 || state.blendMode || state.softMask)) {
      drawTiles();
      return;
    }
    // With an alpha, a blend mode or a soft mask, the tiles are drawn apart and painted as one, or tiles that overlap would show through each other.
    const group = new Surface(mask.x0, mask.y0, mask.width, mask.height, false);
    const outerSurface = this.surface;
    const outerClip = state.clip;
    this.surface = group;
    this.state = copyState(state);
    this.state.clip = { x0: group.x0, y0: group.y0, width: group.width, height: group.height, data: null };
    drawTiles();
    this.state = state;
    this.state.clip = outerClip;
    this.surface = outerSurface;
    this.paintSurface(group, alpha);
  }

  /**
   * The sh operator: paints a shading over everything the clip lets through.
   * @param {string} shadingName
   */
  paintShading(shadingName) {
    const shadings = this.resources.lookup(name('Shading'));
    const shading = shadings instanceof PDFDict ? shadings.lookup(name(shadingName)) : undefined;
    if (!shading) this.fail(`shading /${shadingName} missing from the resources`);
    const shade = this.makeShader(shading, this.state.matrix, false);
    const box = this.clipBox();
    this.paint({ x0: box.x0, y0: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0, data: null }, { shade });
  }

  /**
   * @param {Polygon[]} polygons  A region in device pixels.
   * @returns {(x: number, y: number) => boolean} Whether any part of the region lies in the pixel x, y, within the clip's box.
   */
  touchTester(polygons) {
    const mask = coverPolygons(polygons, false, this.clipBox());
    if (!mask) return () => false;
    return (x, y) => {
      const column = x - mask.x0;
      const row = y - mask.y0;
      return column >= 0 && row >= 0 && column < mask.width && row < mask.height && mask.data[row * mask.width + column] !== 0;
    };
  }

  /**
   * Reads a shading (ISO 32000-1, 8.7.4.5): function based (type 1), axial (type 2) or radial (type 3). The colour
   * of a pixel is that of its centre.
   * @param {import('pdf-lib').PDFObject} shading
   * @param {Matrix} matrix  The space of the shading to device pixels.
   * @param {boolean} isPattern  True for a shading pattern, false for the sh operator.
   * @returns {Shader}
   */
  makeShader(shading, matrix, isPattern) {
    const dict = shading instanceof PDFRawStream ? shading.dict : shading;
    if (!(dict instanceof PDFDict)) this.fail('shading that is not a dictionary');
    const type = numberOf(dict.lookup(name('ShadingType')), 0);
    if (type < 1 || type > 3) this.fail(`shading type ${type} (mesh shadings)`);
    if (isPattern && dict.lookup(name('Background'))) this.fail('shading with a Background');
    if (dict.lookup(name('BBox'))) this.fail('shading with a BBox');
    const inverse = invert(matrix);
    if (!inverse) return () => {};
    const space = this.colourSpace(dict.get(name('ColorSpace')));
    const functionObject = dict.lookup(name('Function'));
    if (!functionObject) this.fail('shading without a Function');
    // One function that gives every component, or one function per component.
    const functions = functionObject instanceof PDFArray ? functionObject.asArray().map((item) => makeFunction(this.context.lookup(item))) : [makeFunction(functionObject)];
    const colourAt = (inputs) => space.toCmyk(functions.length === 1 ? functions[0](inputs) : functions.map((each) => each(inputs)[0]));

    if (type === 1) {
      const domain = this.numbersOf(dict.lookup(name('Domain'))) ?? [0, 1, 0, 1];
      const ownMatrix = this.numbersOf(dict.lookup(name('Matrix'))) ?? IDENTITY;
      const inverseOfOwn = invert(ownMatrix);
      // The domain is painted on every pixel it touches; a pixel whose centre is outside takes the colour of the nearest point of the domain.
      const corners = [[domain[0], domain[2]], [domain[1], domain[2]], [domain[1], domain[3]], [domain[0], domain[3]]];
      const touched = this.touchTester([{ points: corners.flatMap(([u, v]) => apply(matrix, ...apply(ownMatrix, u, v))), closed: true }]);
      return (x, y, out) => {
        if (!touched(x, y)) {
          out[4] = 0;
          return;
        }
        const [userX, userY] = apply(inverse, x + 0.5, y + 0.5);
        const [rawX, rawY] = apply(inverseOfOwn, userX, userY);
        const inputX = Math.min(domain[1], Math.max(domain[0], rawX));
        const inputY = Math.min(domain[3], Math.max(domain[2], rawY));
        const ink = colourAt([inputX, inputY]);
        out[0] = ink[0];
        out[1] = ink[1];
        out[2] = ink[2];
        out[3] = ink[3];
        out[4] = 1;
      };
    }

    const coords = this.numbersOf(dict.lookup(name('Coords')));
    const domain = this.numbersOf(dict.lookup(name('Domain'))) ?? [0, 1];
    const extendObject = dict.lookup(name('Extend'));
    const [extendStart, extendEnd] = extendObject instanceof PDFArray ? extendObject.asArray().map((item) => item === PDFBool.True) : [false, false];
    // The colours along the gradient are worked out once, in steps, and a pixel takes the nearest step.
    const colours = new Float32Array((GRADIENT_STEPS + 1) * 4);
    for (let step = 0; step <= GRADIENT_STEPS; step += 1) colours.set(colourAt([domain[0] + ((domain[1] - domain[0]) * step) / GRADIENT_STEPS]), step * 4);
    const writeColour = (position, out) => {
      const at = Math.round(position * GRADIENT_STEPS) * 4;
      out[0] = colours[at];
      out[1] = colours[at + 1];
      out[2] = colours[at + 2];
      out[3] = colours[at + 3];
      out[4] = 1;
    };

    if (type === 2) {
      // Axial: the position of a point is where it falls on the axis from start to end, 0 to 1.
      const [startX, startY, endX, endY] = coords;
      const axisX = endX - startX;
      const axisY = endY - startY;
      const axisSquared = axisX * axisX + axisY * axisY;
      // Where the gradient is not extended it still paints every pixel that the band between its ends touches.
      const touched = extendStart && extendEnd ? null : this.touchTester([{ points: bandAcrossAxis(coords, extendStart, extendEnd).flatMap(([px, py]) => apply(matrix, px, py)), closed: true }]);
      return (x, y, out) => {
        const userX = inverse[0] * (x + 0.5) + inverse[2] * (y + 0.5) + inverse[4];
        const userY = inverse[1] * (x + 0.5) + inverse[3] * (y + 0.5) + inverse[5];
        let position = ((userX - startX) * axisX + (userY - startY) * axisY) / axisSquared;
        if ((position < 0 && !extendStart) || (position > 1 && !extendEnd)) {
          if (!touched(x, y)) {
            out[4] = 0;
            return;
          }
        }
        position = Math.min(1, Math.max(0, position));
        writeColour(position, out);
      };
    }

    // Radial: circles that grow from the first to the second. A point takes the colour of the last circle through
    // it, which is the larger root of a quadratic equation in the position.
    const [startX, startY, startRadius, endX, endY, endRadius] = coords;
    const centreX = endX - startX;
    const centreY = endY - startY;
    const radiusChange = endRadius - startRadius;
    const a = centreX * centreX + centreY * centreY - radiusChange * radiusChange;
    return (x, y, out) => {
      const userX = inverse[0] * (x + 0.5) + inverse[2] * (y + 0.5) + inverse[4];
      const userY = inverse[1] * (x + 0.5) + inverse[3] * (y + 0.5) + inverse[5];
      const fromStartX = userX - startX;
      const fromStartY = userY - startY;
      const b = fromStartX * centreX + fromStartY * centreY + startRadius * radiusChange;
      const c = fromStartX * fromStartX + fromStartY * fromStartY - startRadius * startRadius;
      const roots = [];
      if (Math.abs(a) < 1e-12) {
        if (b !== 0) roots.push(c / (2 * b));
      } else {
        const discriminant = b * b - a * c;
        if (discriminant >= 0) {
          const root = Math.sqrt(discriminant);
          roots.push((b + root) / a, (b - root) / a);
        }
      }
      roots.sort((first, second) => second - first);
      let position = null;
      for (const root of roots) {
        // A circle of negative radius does not exist, and one past an end counts only when that end is extended.
        if (startRadius + root * radiusChange < 0) continue;
        if (root < 0 && !extendStart) continue;
        if (root > 1 && !extendEnd) continue;
        position = Math.min(1, Math.max(0, root));
        break;
      }
      if (position === null) {
        out[4] = 0;
        return;
      }
      writeColour(position, out);
    };
  }

  // ---------- Images

  /**
   * Paints an image over the unit square of user space, which is where the matrix puts every image (8.9.5).
   * A pixel is painted when its centre is inside the image; after edgesOutward is set, when any part of it is.
   * @param {import('./image.js').DecodedImage} image
   */
  paintImage(image) {
    const { state } = this;
    const { matrix } = state;
    const inverse = invert(matrix);
    if (!inverse) return;
    if (image.stencil && state.fill.pattern) this.fail('ImageMask painted with a pattern');
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => apply(matrix, x, y));
    const box = this.clipBox();
    const x0 = Math.max(box.x0, Math.floor(Math.min(...corners.map((corner) => corner[0]))));
    const x1 = Math.min(box.x1, Math.ceil(Math.max(...corners.map((corner) => corner[0]))));
    const y0 = Math.max(box.y0, Math.floor(Math.min(...corners.map((corner) => corner[1]))));
    const y1 = Math.min(box.y1, Math.ceil(Math.max(...corners.map((corner) => corner[1]))));
    if (x1 <= x0 || y1 <= y0) return;
    const sample = makeSampler(image, matrix, inverse, state.fill.ink);
    const outward = this.edgesOutward;
    const edges = outward ? null : alignedEdges(matrix, corners);
    const shade = (x, y, out) => {
      if (edges) {
        const centreX = x + 0.5;
        const centreY = y + 0.5;
        const insideX = edges.swapped ? centreX >= edges.x0 && centreX < edges.x1 : centreX > edges.x0 && centreX <= edges.x1;
        const insideY = edges.swapped ? centreY > edges.y0 && centreY <= edges.y1 : centreY >= edges.y0 && centreY < edges.y1;
        if (!insideX || !insideY) {
          out[4] = 0;
          return;
        }
      } else if (!outward) {
        const u = inverse[0] * (x + 0.5) + inverse[2] * (y + 0.5) + inverse[4];
        const v = inverse[1] * (x + 0.5) + inverse[3] * (y + 0.5) + inverse[5];
        if (u < 0 || u >= 1 || v < 0 || v >= 1) {
          out[4] = 0;
          return;
        }
      }
      sample(x, y, out);
    };
    this.paint({ x0, y0, width: x1 - x0, height: y1 - y0, data: null }, { shade });
  }

  // ---------- Text

  /**
   * @param {string} fontName
   * @returns {object} The font of that name in the resources, read once.
   */
  fontNamed(fontName) {
    const fonts = this.resources.lookup(name('Font'));
    const dict = fonts instanceof PDFDict ? fonts.lookup(name(fontName)) : undefined;
    if (!dict) this.fail(`font /${fontName} missing from the resources`);
    let font = this.cache.font.get(dict);
    if (!font) {
      font = this.readFont(dict);
      this.cache.font.set(dict, font);
    }
    return font;
  }

  /**
   * Reads a font. Two kinds are drawn, the two Chromium writes: a Type 0 font over TrueType outlines, with two
   * byte codes that are glyph numbers (Identity-H), and a Type 3 font, whose glyphs are small content streams.
   * @param {PDFDict} dict
   * @returns {{kind: 'truetype', outlines: TrueType, widthOf: (code: number) => number, glyphOfCode: Buffer | null,
   *   hinter: Hinter | null, hintingBroken: string | null, hintedPaths: WeakMap<object, import('./geom.js').PathSegment[]>}
   *   | {kind: 'type3', fontMatrix: number[], glyphs: PDFDict, resources: PDFDict | undefined, glyphNames: string[], widthOf: (code: number) => number}}
   *   widthOf gives the advance of a code in text space, for a font size of 1.
   */
  readFont(dict) {
    const subtype = textOf(dict.lookup(name('Subtype')));
    if (subtype === 'Type0') {
      const encoding = dict.lookup(name('Encoding'));
      if (textOf(encoding) !== 'Identity-H') this.fail(`Type0 font with the encoding ${textOf(encoding) ?? 'CMap stream'}`);
      const descendant = this.context.lookup(dict.lookup(name('DescendantFonts')).asArray()[0]);
      const descendantSubtype = textOf(descendant.lookup(name('Subtype')));
      if (descendantSubtype !== 'CIDFontType2') this.fail(`${descendantSubtype} font (CFF/Type 1 outlines)`);
      const fontFile = descendant.lookup(name('FontDescriptor'))?.lookup(name('FontFile2'));
      if (!fontFile) this.fail('CIDFontType2 font without an embedded FontFile2');
      const defaultWidth = numberOf(descendant.lookup(name('DW')), 1000);
      // W lists widths in two forms: a first code and an array of widths, or a first code, a last code and one width for all of them.
      const widths = new Map();
      const widthArray = descendant.lookup(name('W'));
      if (widthArray instanceof PDFArray) {
        const items = widthArray.asArray().map((item) => this.context.lookup(item));
        for (let i = 0; i < items.length;) {
          const first = items[i].asNumber();
          if (items[i + 1] instanceof PDFArray) {
            items[i + 1].asArray().forEach((width, offset) => widths.set(first + offset, this.context.lookup(width).asNumber()));
            i += 2;
          } else {
            for (let code = first; code <= items[i + 1].asNumber(); code += 1) widths.set(code, items[i + 2].asNumber());
            i += 3;
          }
        }
      }
      const cidToGid = descendant.lookup(name('CIDToGIDMap'));
      let glyphOfCode = null;
      if (cidToGid instanceof PDFRawStream) glyphOfCode = decodeStream(cidToGid).bytes;
      else if (cidToGid && textOf(cidToGid) !== 'Identity') this.fail(`CIDToGIDMap ${textOf(cidToGid)}`);
      return { kind: 'truetype', outlines: new TrueType(decodeStream(fontFile).bytes), widthOf: (code) => (widths.get(code) ?? defaultWidth) / 1000, glyphOfCode, hinter: null, hintingBroken: null, hintedPaths: new WeakMap() };
    }
    if (subtype === 'Type3') {
      const fontMatrix = this.numbersOf(dict.lookup(name('FontMatrix')));
      const firstCode = numberOf(dict.lookup(name('FirstChar')), 0);
      const widths = this.numbersOf(dict.lookup(name('Widths'))) ?? [];
      const encoding = dict.lookup(name('Encoding'));
      const differences = encoding instanceof PDFDict ? encoding.lookup(name('Differences')) : undefined;
      if (!(differences instanceof PDFArray)) this.fail('Type3 font without an Encoding/Differences');
      // Differences is a code followed by the names of the glyphs from that code on, and so again.
      const glyphNames = [];
      let code = 0;
      for (const reference of differences.asArray()) {
        const item = this.context.lookup(reference);
        if (item instanceof PDFNumber) code = item.asNumber();
        else {
          glyphNames[code] = item.decodeText();
          code += 1;
        }
      }
      return {
        kind: 'type3',
        fontBox: this.numbersOf(dict.lookup(name('FontBBox'))),
        fontMatrix,
        glyphs: dict.lookup(name('CharProcs')),
        resources: dict.lookup(name('Resources')),
        glyphNames,
        widthOf: (charCode) => (widths[charCode - firstCode] ?? 0) * fontMatrix[0],
      };
    }
    return this.fail(`font of type ${subtype}`);
  }

  /**
   * Draws a string of text, glyph by glyph (ISO 32000-1, 9.4.4).
   * @param {Buffer} string
   * @param {Matrix} textMatrix
   * @returns {Matrix} The text matrix after the string.
   */
  showText(string, textMatrix) {
    const { state } = this;
    const { font } = state;
    if (!font) this.fail('text shown without a font');
    const textAlpha = FILLING_TEXT_MODES.has(state.renderMode) ? state.fillAlpha : STROKING_TEXT_MODES.has(state.renderMode) ? state.strokeAlpha : 1;
    if (this.softMaskUsed && textAlpha < 1) this.edgesOutward = true;
    const bytesPerCode = font.kind === 'truetype' ? 2 : 1;
    let matrix = textMatrix;
    for (let i = 0; i + bytesPerCode <= string.length; i += bytesPerCode) {
      const code = bytesPerCode === 2 ? (string[i] << 8) | string[i + 1] : string[i];
      const glyphMatrix = multiply([state.fontSize * state.horizontalScale, 0, 0, state.fontSize, 0, state.rise], multiply(matrix, state.matrix));
      this.drawGlyph(font, code, glyphMatrix, matrix);
      // Word spacing counts for the one-byte code 32 only.
      const wordSpacing = bytesPerCode === 1 && code === 32 ? state.wordSpacing : 0;
      const advance = (font.widthOf(code) * state.fontSize + state.characterSpacing + wordSpacing) * state.horizontalScale;
      matrix = multiply([1, 0, 0, 1, advance, 0], matrix);
    }
    return matrix;
  }

  /** ET: the text shown with a clipping render mode since BT becomes the clip. */
  applyTextClip() {
    if (!this.textClip) return;
    const polygons = this.textClip;
    this.textClip = null;
    this.intersectClip(polygons.length ? fillPolygons(polygons, false, this.clipBox(), 'coverage') : null);
  }

  /**
   * The outline of a glyph fitted to the pixel grid by the font's own instructions, as Ghostscript draws it: the font is
   * set to a size in whole pixels per em (when its header says so; otherwise to the exact size), the glyph is fitted at
   * that size, and the result is put on a whole pixel. The glyph may be turned, mirrored or sheared (a slanted font made from an upright one), but not stretched.
   * @param {{outlines: TrueType, hinter: Hinter | null, hintingBroken: string | null, hintedPaths: WeakMap<object, import('./geom.js').PathSegment[]>}} font
   * @param {number} glyph
   * @param {Matrix} glyphMatrix  Glyph space, at a font size of 1, to device pixels.
   * @returns {{path: import('./geom.js').PathSegment[], matrix: Matrix} | null} The path in pixels and the matrix that places it,
   *   or null when the glyph is drawn from its exact outline: the font has no usable instructions, or the text is stretched.
   */
  hintedGlyph(font, glyph, glyphMatrix) {
    const [a, b, c, d, e, f] = glyphMatrix;
    const size = Math.hypot(a, b);
    // The size across is the first column of the matrix; the size up is the area over it, which a shear does not change.
    if (font.hintingBroken || !(size >= MIN_HINTED_SIZE && size <= MAX_HINTED_SIZE) || Math.abs(size - Math.abs(a * d - b * c) / size) > 0.01 * size) return null;
    // The size is taken in 26.6 fixed point, so that 40.4997 pixels per em is 40.5.
    const sized = Math.round(size * 64) / 64;
    let contours;
    try {
      font.hinter ??= new Hinter(font.outlines);
      contours = font.hinter.hintedContours(glyph, font.hinter.forcesWholePixels ? Math.round(sized) : sized);
    } catch (error) {
      if (!(error instanceof HintingUnsupported)) throw error;
      font.hintingBroken = error.message;
      this.hintingFallbacks.push(error.message);
      return null;
    }
    if (!contours) return null;
    // The fitted outline is in pixels and is not scaled back to the exact size.
    let path = font.hintedPaths.get(contours);
    if (!path) font.hintedPaths.set(contours, (path = pathOfContours(contours)));
    return { path, matrix: [a / size, b / size, c / size, d / size, wholePixel(e), wholePixel(f)] };
  }

  /**
   * Draws one glyph.
   * @param {object} font  As readFont gives it.
   * @param {number} code
   * @param {Matrix} glyphMatrix  Glyph space, at a font size of 1, to device pixels.
   * @param {Matrix} textMatrix
   */
  drawGlyph(font, code, glyphMatrix, textMatrix) {
    const { state } = this;
    const { renderMode } = state;
    if (font.kind === 'truetype') {
      const glyph = font.glyphOfCode ? (font.glyphOfCode[code * 2] << 8) | font.glyphOfCode[code * 2 + 1] : code;
      // The render modes (9.3.6): 0 fill, 1 stroke, 2 both, 3 neither, and 4 to 7 the same with the glyph added to the clip.
      const fills = renderMode === 0 || renderMode === 2 || renderMode === 4 || renderMode === 6;
      const strokes = renderMode === 1 || renderMode === 2 || renderMode === 5 || renderMode === 6;
      const clips = renderMode >= 4;
      const fromFontUnits = [1 / font.outlines.unitsPerEm, 0, 0, 1 / font.outlines.unitsPerEm, 0, 0];
      const toDevice = multiply(fromFontUnits, glyphMatrix);
      if (fills) {
        // Only the ink is fitted to the grid; a stroke and a clip follow the exact outline.
        const hinted = this.hintedGlyph(font, glyph, glyphMatrix);
        const path = hinted ? hinted.path : font.outlines.outline(glyph);
        if (path.length) this.paintPolygons(flatten(path, hinted ? hinted.matrix : toDevice), false, state.fill, 'coverage');
      }
      if (clips || strokes) {
        const path = font.outlines.outline(glyph);
        if (clips) (this.textClip ??= []).push(...flatten(path, toDevice));
        if (strokes) {
          // The line width and the dashes are sizes in user space: the glyph is taken there, and its stroke through the matrix of the state.
          const toUser = multiply(multiply(fromFontUnits, [state.fontSize * state.horizontalScale, 0, 0, state.fontSize, 0, state.rise]), textMatrix);
          this.paintPolygons(this.strokeOutline(flatten(path, toUser), state.matrix), false, state.stroke, 'touch', state.strokeAlpha);
        }
      }
      return;
    }
    if (renderMode === 3) return;
    if (renderMode !== 0) this.fail(`text render mode ${renderMode} with a Type3 font`);
    const glyphName = font.glyphNames[code];
    const glyph = glyphName ? font.glyphs.lookup(name(glyphName)) : undefined;
    // A code with no glyph draws nothing.
    if (!(glyph instanceof PDFRawStream)) return;
    const outer = { state: this.state, stack: this.stack, path: this.path, resources: this.resources, streamMatrix: this.streamMatrix, colourLocked: this.colourLocked, inType3Glyph: this.inType3Glyph, glyphCells: this.glyphCells };
    this.state = copyState(this.state);
    this.stack = [];
    this.state.matrix = multiply(font.fontMatrix, glyphMatrix);
    // The whole glyph is text, and is painted with the alpha of fills, its strokes too.
    this.state.strokeAlpha = this.state.fillAlpha;
    this.inType3Glyph = true;
    this.colourLocked = false;
    const operations = this.operationsOf(glyph);
    const cells = this.glyphCellsFor(font, operations);
    this.glyphCells = cells;
    const paint = this.state.fill;
    const alpha = this.state.fillAlpha;
    this.run(operations, font.resources ?? this.resources, this.state.matrix);
    if (cells) this.paintMask(cells.toMask(), paint, alpha);
    Object.assign(this, outer);
  }

  /**
   * Chooses how a Type 3 glyph is drawn. A glyph that gives no colour of its own (d1) and only fills or strokes shapes is
   * a mask: it is drawn in cells (see glyph.js), as Ghostscript does. The origin of the glyph is moved, in the state.
   * @param {object} font  As readFont gives it.
   * @param {import('./lexer.js').Operation[]} operations  The glyph.
   * @returns {GlyphCells | null} null for any other glyph.
   */
  glyphCellsFor(font, operations) {
    if (operations[0]?.op !== 'd1' || operations.some(({ op }) => NOT_A_MASK.has(op))) return null;
    const glyphBox = operations[0].args.slice(2, 6);
    let grid = glyphGrid(0, 0, true);
    if (font.fontBox) {
      const { width, height } = boxSize(font.fontBox, this.state.matrix);
      grid = glyphGrid(width, height, insideFontBox(glyphBox, font.fontBox));
    }
    this.state.matrix = snapGlyphOrigin(this.state.matrix, grid);
    return new GlyphCells(grid);
  }
}

/**
 * @param {SoftMask} softMask
 * @param {number} x  A device pixel.
 * @param {number} y
 * @returns {number} How much of what is painted there shows, 0 to 1.
 */
function softMaskAt(softMask, x, y) {
  const localX = x - softMask.x0;
  const localY = y - softMask.y0;
  if (localX < 0 || localY < 0 || localX >= softMask.width || localY >= softMask.height) return softMask.outside;
  return softMask.data[localY * softMask.width + localX] / 255;
}

/** What a Type 3 glyph may not do to be drawn as a mask of cells: draw images or shadings, or clip. */
const NOT_A_MASK = new Set(['Do', 'BI', 'sh', 'W', 'W*', 'gs']);

/**
 * The edges of an image that is not turned, or is turned by a quarter turn, as Ghostscript decides them. Each edge is
 * cut down to 1/256 of a pixel. A pixel is painted when its centre is in (left, right] across and [top, bottom) down;
 * for a quarter turn, in [left, right) across and (top, bottom] down.
 * @param {Matrix} matrix
 * @param {number[][]} corners  The four corners of the image in device pixels.
 * @returns {{x0: number, x1: number, y0: number, y1: number, swapped: boolean} | null} null for an image turned by another angle.
 */
function alignedEdges(matrix, corners) {
  const [a, b, c, d] = matrix;
  const swapped = a === 0 && d === 0;
  if (!swapped && (b !== 0 || c !== 0)) return null;
  const cut = (value) => Math.floor(value * 256) / 256;
  const across = corners.map((corner) => corner[0]);
  const down = corners.map((corner) => corner[1]);
  return { x0: cut(Math.min(...across)), x1: cut(Math.max(...across)), y0: cut(Math.min(...down)), y1: cut(Math.max(...down)), swapped };
}

/** A device pixel that covers many pixels of an image reads at most this many of them each way. */
const MAX_TAPS = 16;

/**
 * Makes the function that gives the colour of an image at a device pixel. An image drawn smaller than it is has
 * several of its pixels under one device pixel: the device pixel is read at a grid of points, as many each way as
 * image pixels fall under it, and takes their mean. Each point is read between the four image pixels around it
 * (bilinear), so an image drawn larger than it is has soft steps and not blocks.
 * @param {import('./image.js').DecodedImage} image
 * @param {Matrix} matrix  The unit square of the image to device pixels.
 * @param {Matrix} inverse  The inverse of matrix.
 * @param {number[]} fillInk  The colour a stencil is painted with.
 * @returns {Shader}
 */
function makeSampler(image, matrix, inverse, fillInk) {
  const { width, height, ink, alpha, stencil } = image;
  const alphaWidth = alpha ? alpha.width : 0;
  const alphaHeight = alpha ? alpha.height : 0;
  const alphaData = alpha ? alpha.data : null;
  // How many image pixels one device pixel covers, along each side of the image.
  const acrossPerPixel = width / Math.hypot(matrix[0], matrix[1]);
  const downPerPixel = height / Math.hypot(matrix[2], matrix[3]);
  const tapsX = Math.min(MAX_TAPS, Math.max(1, Math.ceil(acrossPerPixel - 1e-6)));
  const tapsY = Math.min(MAX_TAPS, Math.max(1, Math.ceil(downPerPixel - 1e-6)));
  const taps = tapsX * tapsY;
  const sum = [0, 0, 0, 0];
  const addInk = (imageX, imageY, weight) => {
    const at = (imageY * width + imageX) * 4;
    sum[0] += ink[at] * weight;
    sum[1] += ink[at + 1] * weight;
    sum[2] += ink[at + 2] * weight;
    sum[3] += ink[at + 3] * weight;
  };
  /** The alpha at an image pixel; when the mask has another size than the image, at the same place of the mask. */
  const alphaAt = (u, v, imageX, imageY) => {
    if (!alphaData) return 255;
    if (alphaWidth === width && alphaHeight === height) return alphaData[imageY * alphaWidth + imageX];
    return alphaData[Math.min(alphaHeight - 1, Math.floor((1 - v) * alphaHeight)) * alphaWidth + Math.min(alphaWidth - 1, Math.floor(u * alphaWidth))];
  };
  return (x, y, out) => {
    let alphaSum = 0;
    sum[0] = 0;
    sum[1] = 0;
    sum[2] = 0;
    sum[3] = 0;
    for (let tapY = 0; tapY < tapsY; tapY += 1) {
      for (let tapX = 0; tapX < tapsX; tapX += 1) {
        const deviceX = x + (tapX + 0.5) / tapsX;
        const deviceY = y + (tapY + 0.5) / tapsY;
        // u and v are the place in the unit square of the image; v counts upwards and the rows of an image count downwards.
        let u = inverse[0] * deviceX + inverse[2] * deviceY + inverse[4];
        let v = inverse[1] * deviceX + inverse[3] * deviceY + inverse[5];
        u = u < 0 ? 0 : u > 0.999999 ? 0.999999 : u;
        v = v < 0 ? 0 : v > 0.999999 ? 0.999999 : v;
        // The centre of an image pixel is at its number plus one half; a neighbour past the edge is the edge pixel.
        const column = u * width - 0.5;
        const row = (1 - v) * height - 0.5;
        const left = Math.floor(column);
        const top = Math.floor(row);
        const shareRight = column - left;
        const shareBelow = row - top;
        for (let corner = 0; corner < 4; corner += 1) {
          const imageX = Math.min(width - 1, Math.max(0, left + (corner & 1)));
          const imageY = Math.min(height - 1, Math.max(0, top + (corner >> 1)));
          const weight = ((corner & 1) ? shareRight : 1 - shareRight) * ((corner >> 1) ? shareBelow : 1 - shareBelow);
          const opacity = alphaAt((imageX + 0.5) / width, 1 - (imageY + 0.5) / height, imageX, imageY);
          // The ink is weighed by its alpha, so that the colour of a transparent pixel does not bleed into its neighbours.
          if (!stencil) addInk(imageX, imageY, opacity * weight);
          alphaSum += opacity * weight;
        }
      }
    }
    if (stencil) {
      out[0] = fillInk[0];
      out[1] = fillInk[1];
      out[2] = fillInk[2];
      out[3] = fillInk[3];
      out[4] = alphaSum / (taps * 255);
      return;
    }
    if (alphaSum <= 0) {
      out[4] = 0;
      return;
    }
    const scale = 1 / alphaSum;
    out[0] = sum[0] * scale;
    out[1] = sum[1] * scale;
    out[2] = sum[2] * scale;
    out[3] = sum[3] * scale;
    out[4] = alphaSum / (taps * 255);
  };
}
