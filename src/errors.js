// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

/**
 * Every reason a run can fail that a caller can act on. The list is short on purpose: a code names what to do next,
 * not where in the tool the failure happened, so a new message joins an existing code before it gets one of its own.
 * Codes are never renamed or removed in a minor release.
 */
export const ERROR_CODES = Object.freeze({
  /** An option or an argument is not valid: a bleed, an underlay, a timeout, a resolution, a format, the usage of the command line. */
  INVALID_OPTION: 'INVALID_OPTION',
  /** The page file to print cannot be read. */
  INPUT_NOT_FOUND: 'INPUT_NOT_FOUND',
  /** The page did not finish loading within the timeout. */
  PAGE_TIMEOUT: 'PAGE_TIMEOUT',
  /** The playwright package is not installed. */
  PLAYWRIGHT_MISSING: 'PLAYWRIGHT_MISSING',
  /** Playwright is there, but its Chromium browser is not installed. */
  CHROMIUM_MISSING: 'CHROMIUM_MISSING',
  /** The Ghostscript engine was asked for, and Ghostscript is not installed. */
  GHOSTSCRIPT_MISSING: 'GHOSTSCRIPT_MISSING',
  /** Ghostscript is there but did not do its work: a broken install, or a run that failed. */
  GHOSTSCRIPT_FAILED: 'GHOSTSCRIPT_FAILED',
  /** The ICC profile cannot be read, is not a CMYK profile, or is not given as a path or as bytes. */
  INVALID_PROFILE: 'INVALID_PROFILE',
  /** The colour table is missing, is not valid JSON, or has an entry that is not valid. */
  INVALID_COLOUR_TABLE: 'INVALID_COLOUR_TABLE',
  /** The PDF given to exportAs is not one that convert wrote, or the PDF given to convert is one that it already wrote. */
  INVALID_PDF: 'INVALID_PDF',
  /** A path asked for by the MCP server is outside the folder it is confined to (OPEN_PRESS_ROOT). */
  OUTSIDE_ROOT: 'OUTSIDE_ROOT',
  /** The native engine does not draw something in the PDF. The message names it and its page; the way out is the engine 'ghostscript'. */
  RASTER_UNSUPPORTED: 'RASTER_UNSUPPORTED',
  /** The command line cannot write the output, because its folder does not exist. */
  OUTPUT_NOT_WRITTEN: 'OUTPUT_NOT_WRITTEN',
});

/**
 * One of the codes of ERROR_CODES.
 * @typedef {keyof typeof ERROR_CODES} ErrorCode
 */

/**
 * The error of every failure the tool explains itself. Its message is one plain sentence for a person; its code is
 * for a program, which should read the code and never match the words of the message.
 */
export class OpenPressError extends Error {
  /**
   * @param {ErrorCode} code  One of ERROR_CODES.
   * @param {string} message  One plain sentence.
   * @param {{cause?: unknown}} [options]  The error underneath, when there is one.
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = 'OpenPressError';
    /** @type {ErrorCode} */
    this.code = code;
  }
}
