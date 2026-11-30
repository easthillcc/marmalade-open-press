// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import { lstat, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, OpenPressError } from './errors.js';
import { isPresetName } from './table.js';

/**
 * The folder the server is confined to: OPEN_PRESS_ROOT, read at each call, like OPEN_PRESS_GS.
 * @returns {string | null}  The value when it is set and not empty, otherwise null (no confinement).
 */
export function rootFolder() {
  const root = process.env.OPEN_PRESS_ROOT;
  return root === undefined || root === '' ? null : root;
}

/**
 * The real path of the folder the server is confined to.
 * @returns {Promise<string | null>}  Null when OPEN_PRESS_ROOT is not set (no confinement).
 * @throws {OpenPressError} One plain sentence, when the root is not a folder that exists.
 */
export async function confinementRoot() {
  const configured = rootFolder();
  if (configured === null) return null;
  const root = await realpath(resolve(configured)).catch(() => null);
  if (root === null || !(await stat(root).then((info) => info.isDirectory(), () => false))) {
    throw new OpenPressError(ERROR_CODES.INVALID_OPTION, `OPEN_PRESS_ROOT must name a folder that exists (${configured}).`);
  }
  return root;
}

/**
 * Writes one file of a confined run so that it cannot land outside the root. Whatever is at the name is removed first
 * (a link is removed itself, never followed), and the file is then created exclusively, so a link planted in between
 * makes the write fail instead of being followed. The real folder it goes to must be inside the root.
 * @param {string} root  The real path of the root folder.
 * @param {string} path  The file to write.
 * @param {Uint8Array} data
 * @returns {Promise<void>}
 * @throws {OpenPressError} OUTSIDE_ROOT, when the folder of the file is not inside the root.
 */
export async function writeConfined(root, path, data) {
  const folder = await realpath(dirname(resolve(path))).catch(() => null);
  if (folder === null || !isInside(root, folder)) {
    throw new OpenPressError(ERROR_CODES.OUTSIDE_ROOT, `The file to write must be inside the folder the server is confined to (${root}).`);
  }
  await rm(path, { force: true });
  await writeFile(path, data, { flag: 'wx' });
}

/**
 * Follows symbolic links as far as the path exists. The output file does not exist yet, so the deepest folder that
 * does is resolved, and the rest of the name is added back. A link that points nowhere is refused: it could be made
 * to point outside later, and writing through it would follow it.
 * @param {string} path  An absolute path.
 * @returns {Promise<string | null>}  The real path, or null when a dangling link is in the way.
 */
async function realPathOrAncestor(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (await lstat(path).then(() => true, () => false)) return null;
  const parent = dirname(path);
  if (parent === path) return path;
  const real = await realPathOrAncestor(parent);
  return real === null ? null : join(real, basename(path));
}

/**
 * @param {string} root  The real path of the root folder.
 * @param {string} path  A real path.
 * @returns {boolean}  True when the path is the root or below it.
 */
function isInside(root, path) {
  const inside = relative(root, path);
  return inside === '' || (!inside.startsWith('..') && !isAbsolute(inside));
}

/**
 * Applies OPEN_PRESS_ROOT to the arguments of html_to_print_pdf. With no root, the arguments come back as they are.
 * With one, output, profile, colours (when a path, not a preset such as "classic") and input (when a file path or a
 * file:// URL) must resolve inside it, after ".." and symbolic links are followed, and a relative path is read from
 * the root. Each such argument comes back as an absolute path, so that what is checked is what is opened.
 *
 * This guards the arguments of the tool and nothing more. It is not a sandbox: an http(s) URL or HTML markup as input
 * is still allowed, because the root confines files, not the network, and the page that is drawn can still load its
 * own file:// or network sub-resources.
 * @param {Record<string, unknown>} args  The arguments, already checked for their types.
 * @param {string | null} [root]  The real path from confinementRoot, when the caller already has it.
 * @returns {Promise<Record<string, unknown>>}  The arguments, with the paths made absolute inside the root.
 * @throws {OpenPressError} One plain sentence, when the root is not a folder or an argument is outside it.
 */
export async function confineArguments(args, root = undefined) {
  if (root === undefined) root = await confinementRoot();
  if (root === null) return args;
  const refusal = (name) => new OpenPressError(ERROR_CODES.OUTSIDE_ROOT, `${name} must be inside the folder the server is confined to (${root}).`);
  /**
   * @param {string} name  The argument.
   * @param {string} path  Its path, as given.
   * @returns {Promise<string>}  The absolute path, inside the root.
   */
  const confine = async (name, path) => {
    // A path that cannot be resolved at all (a symbolic link loop, a folder that cannot be read) is refused, not passed on.
    const real = await realPathOrAncestor(resolve(root, path)).catch(() => null);
    if (real === null || !isInside(root, real)) throw refusal(name);
    return real;
  };

  const confined = { ...args };
  for (const name of ['output', 'profile']) {
    if (typeof args[name] === 'string') confined[name] = await confine(name, args[name]);
  }
  if (typeof args.colours === 'string' && !isPresetName(args.colours)) confined.colours = await confine('colours', args.colours);
  const { input } = args;
  if (typeof input === 'string' && !input.trimStart().startsWith('<') && !/^https?:\/\//i.test(input)) {
    let path = input;
    if (/^file:\/\//i.test(input)) {
      try {
        path = fileURLToPath(input);
      } catch {
        throw refusal('input');
      }
    }
    confined.input = await confine('input', path);
  }
  return confined;
}
