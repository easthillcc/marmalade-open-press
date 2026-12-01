// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

/**
 * What the rasteriser throws when it meets something it does not draw. It never draws a guess: a page is drawn
 * whole or refused. The caller turns this into an OpenPressError (see rasterisenative.js).
 */
export class RasterError extends Error {
  /**
   * @param {string} feature  What is not drawn, as words that fit before "is not supported": 'overprint', 'Lab colour space'.
   * @param {number} [page]  The page number, from 1. The parts that do not know their page leave it out, and the renderer fills it in.
   * @param {{cause?: unknown, unexpected?: boolean}} [options]  unexpected marks a failure the engine did not foresee, as against a refusal.
   */
  constructor(feature, page, options = {}) {
    super(`${feature} is not supported by the rasteriser`, { cause: options.cause });
    this.name = 'RasterError';
    /** @type {string} */
    this.feature = feature;
    /** @type {number | undefined} */
    this.page = page;
    /** @type {boolean} */
    this.unexpected = options.unexpected === true;
  }
}
