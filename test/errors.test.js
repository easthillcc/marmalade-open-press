// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import * as library from '../src/index.js';
import { ERROR_CODES, OpenPressError } from '../src/errors.js';
import { jsonError } from '../src/jsonreport.js';

const SRC = new URL('../src/', import.meta.url);

/** @returns {Promise<Map<string, string>>}  The text of every file in src and in the folders inside it, by its path from src. */
async function sources() {
  const names = (await readdir(SRC, { recursive: true })).filter((name) => name.endsWith('.js'));
  return new Map(await Promise.all(names.map(async (name) => [name, await readFile(new URL(name, SRC), 'utf8')])));
}

test('an OpenPressError is an Error with a code, a name and a cause', () => {
  const cause = new Error('underneath');
  const error = new OpenPressError(ERROR_CODES.INVALID_PROFILE, 'One sentence.', { cause });
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'OpenPressError');
  assert.equal(error.code, 'INVALID_PROFILE');
  assert.equal(error.message, 'One sentence.');
  assert.equal(error.cause, cause);
  assert.equal(new OpenPressError('INVALID_OPTION', 'No cause.').cause, undefined);
});

test('the codes are frozen, each is its own name, and the library exports them', () => {
  assert.ok(Object.isFrozen(ERROR_CODES));
  for (const [name, code] of Object.entries(ERROR_CODES)) assert.equal(code, name);
  assert.equal(library.ERROR_CODES, ERROR_CODES);
  assert.equal(library.OpenPressError, OpenPressError);
});

test('every code is used by a site in src', async () => {
  const text = [...(await sources()).entries()].filter(([name]) => name !== 'errors.js').map(([, body]) => body).join('\n');
  for (const code of Object.keys(ERROR_CODES)) {
    assert.match(text, new RegExp(`ERROR_CODES\\.${code}\\b`), code);
  }
});

test('only the places that guard an invariant still throw a bare Error', async () => {
  // These guard an invariant of the tool itself, or are the refusals of the PostScript calculator, whose
  // programs come from Chromium, not from a person. Everything else says what went wrong with an OpenPressError.
  const bare = new Map([
    ['calculator.js', 15],
    ['flatten.js', 1],
    ['flattennative.js', 1],
    ['pdfx.js', 1],
    ['pdfx13.js', 1],
    ['profile.js', 1],
    ['shadings.js', 1],
  ]);
  for (const [name, body] of await sources()) {
    const count = body.match(/throw new Error\(/g)?.length ?? 0;
    assert.equal(count, bare.get(name) ?? 0, name);
  }
});

test('a failure that is not an OpenPressError has no code in the JSON', () => {
  assert.equal(jsonError('Something else.').code, null);
  assert.equal(jsonError('Something else.', undefined).code, null);
});
