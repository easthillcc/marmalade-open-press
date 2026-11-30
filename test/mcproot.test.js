// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { callTool } from '../src/mcpcall.js';
import { run } from '../src/cli.js';
import { confineArguments, writeConfined } from '../src/mcproot.js';

const SMALL = '<style>@page { size: 50mm 50mm; margin: 0 }</style><p style="color: #333">Hello</p>';
const call = (args) => callTool({ name: 'html_to_print_pdf', arguments: args });

/**
 * Makes a root folder and a sibling folder outside it, and sets OPEN_PRESS_ROOT to the root until the test ends.
 * @returns {Promise<{root: string, outside: string}>}  The real paths of the two folders.
 */
async function confinedFolders(t) {
  const base = await realpath(await mkdtemp(join(import.meta.dirname, 'mcproot.local.')));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const before = process.env.OPEN_PRESS_ROOT;
  process.env.OPEN_PRESS_ROOT = root;
  t.after(async () => {
    if (before === undefined) delete process.env.OPEN_PRESS_ROOT;
    else process.env.OPEN_PRESS_ROOT = before;
    await rm(base, { recursive: true, force: true });
  });
  return { root, outside };
}

const refused = (name, root) => `${name} must be inside the folder the server is confined to (${root}).`;

test('with no root, or an empty one, the arguments are left alone', async () => {
  const before = process.env.OPEN_PRESS_ROOT;
  try {
    const args = { input: 'a.html', output: '../elsewhere/a.pdf', profile: '/p/x.icc', colours: '/c/t.json' };
    delete process.env.OPEN_PRESS_ROOT;
    assert.equal(await confineArguments(args), args);
    process.env.OPEN_PRESS_ROOT = '';
    assert.equal(await confineArguments(args), args);
  } finally {
    if (before === undefined) delete process.env.OPEN_PRESS_ROOT;
    else process.env.OPEN_PRESS_ROOT = before;
  }
});

test('a root that is missing or is a file is an error that says so', async (t) => {
  const { root } = await confinedFolders(t);
  const file = join(root, 'plain.txt');
  await writeFile(file, 'x');
  for (const bad of [join(root, 'nowhere'), file]) {
    process.env.OPEN_PRESS_ROOT = bad;
    const result = await call({ input: SMALL, output: join(root, 'a.pdf') });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, `OPEN_PRESS_ROOT must name a folder that exists (${bad}).`);
    assert.equal(result.structuredContent.code, 'INVALID_OPTION');
  }
});

test('output, profile, colours and a file input outside the root are refused before anything is written', async (t) => {
  const { root, outside } = await confinedFolders(t);
  await writeFile(join(outside, 'page.html'), SMALL);
  const cases = [
    [{ input: SMALL, output: join(outside, 'a.pdf') }, 'output'],
    [{ input: SMALL, output: join(root, 'a.pdf'), profile: join(outside, 'p.icc') }, 'profile'],
    [{ input: SMALL, output: join(root, 'a.pdf'), colours: join(outside, 't.json') }, 'colours'],
    [{ input: join(outside, 'page.html'), output: join(root, 'a.pdf') }, 'input'],
    [{ input: pathToFileURL(join(outside, 'page.html')).href, output: join(root, 'a.pdf') }, 'input'],
    [{ input: 'file://otherhost/etc/passwd', output: join(root, 'a.pdf') }, 'input'],
  ];
  for (const [args, name] of cases) {
    const result = await call(args);
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.error, refused(name, root));
    assert.deepEqual(Object.keys(result.structuredContent), ['tool', 'version', 'ok', 'exitCode', 'error', 'code']);
    assert.equal(result.structuredContent.code, 'OUTSIDE_ROOT', name);
  }
  await assert.rejects(readFile(join(outside, 'a.pdf')), { code: 'ENOENT' });
});

test('".." segments cannot leave the root', async (t) => {
  const { root } = await confinedFolders(t);
  await assert.rejects(confineArguments({ input: SMALL, output: join(root, '..', 'outside', 'a.pdf') }), { message: refused('output', root) });
  await assert.rejects(confineArguments({ input: SMALL, output: '../outside/a.pdf' }), { message: refused('output', root) });
  await assert.rejects(confineArguments({ input: join(root, 'sub', '..', '..', 'x.html'), output: 'a.pdf' }), { message: refused('input', root) });
});

test('a symbolic link cannot leave the root, whether it is a folder, a file or a dangling link', async (t) => {
  const { root, outside } = await confinedFolders(t);
  await writeFile(join(outside, 'page.html'), SMALL);
  await symlink(outside, join(root, 'folder-link'));
  await symlink(join(outside, 'page.html'), join(root, 'file-link.html'));
  await symlink(join(outside, 'not-yet.pdf'), join(root, 'dangling.pdf'));
  await assert.rejects(confineArguments({ input: SMALL, output: join(root, 'folder-link', 'a.pdf') }), { message: refused('output', root) });
  await assert.rejects(confineArguments({ input: SMALL, output: 'folder-link/new/deeper/a.pdf' }), { message: refused('output', root) });
  await assert.rejects(confineArguments({ input: 'file-link.html', output: 'a.pdf' }), { message: refused('input', root) });
  await assert.rejects(confineArguments({ input: SMALL, output: 'dangling.pdf' }), { message: refused('output', root) });
});

test('a relative path is read from the root, and a preset name is not a path', async (t) => {
  const { root } = await confinedFolders(t);
  const confined = await confineArguments({ input: 'pages/a.html', output: 'out/a.pdf', profile: 'p.icc', colours: 'classic' });
  assert.deepEqual(confined, { input: join(root, 'pages', 'a.html'), output: join(root, 'out', 'a.pdf'), profile: join(root, 'p.icc'), colours: 'classic' });
  // A colour table with a dot or a slash in its name is a path, and is checked.
  assert.equal((await confineArguments({ input: SMALL, output: 'a.pdf', colours: 'house.json' })).colours, join(root, 'house.json'));
  // http(s) addresses and markup are not files: the root confines files, not the network.
  const open = { input: 'https://example.com/page.html', output: 'a.pdf' };
  assert.equal((await confineArguments(open)).input, open.input);
  assert.equal((await confineArguments({ input: `  ${SMALL}`, output: 'a.pdf' })).input, `  ${SMALL}`);
});

test('a run inside the root works, with a relative input and output and the classic preset', async (t) => {
  const { root } = await confinedFolders(t);
  await writeFile(join(root, 'page.html'), SMALL);
  const result = await call({ input: 'page.html', output: 'out.pdf', colours: 'classic' });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent.files, [join(root, 'out.pdf')]);
  assert.equal((await readFile(join(root, 'out.pdf'))).toString('latin1', 0, 8), '%PDF-1.6');
});

const gsMissing = (await import('../src/ghostscript.js')).ghostscriptVersion().then((version) => version === null);

test('a link planted at a TIFF page name is replaced, not followed, and the run succeeds', async (t) => {
  if (await gsMissing) return t.skip('Ghostscript is not installed');
  const { root, outside } = await confinedFolders(t);
  const victim = join(outside, 'victim.tif');
  await writeFile(victim, 'untouched');
  await symlink(victim, join(root, 'out-1.tif'));
  const result = await call({ input: SMALL, output: 'out.tif', format: 'tiff', dpi: 72 });
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  assert.equal(await readFile(victim, 'utf8'), 'untouched');
  assert.equal((await lstat(join(root, 'out-1.tif'))).isSymbolicLink(), false);
  assert.ok((await readFile(join(root, 'out-1.tif'))).length > 100);
  assert.deepEqual(result.structuredContent.files, [join(root, 'out-1.tif')]);
});

test('a link at the output name of a PDF that points out of the root is refused, and its target is untouched', async (t) => {
  const { root, outside } = await confinedFolders(t);
  const victim = join(outside, 'victim.pdf');
  await writeFile(victim, 'untouched');
  await symlink(victim, join(root, 'a.pdf'));
  const result = await call({ input: SMALL, output: 'a.pdf' });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'OUTSIDE_ROOT');
  assert.equal(await readFile(victim, 'utf8'), 'untouched');
});

test('writeConfined replaces a link planted at the name and refuses a folder outside the root', async (t) => {
  const { root, outside } = await confinedFolders(t);
  const victim = join(outside, 'victim.pdf');
  await writeFile(victim, 'untouched');
  await symlink(victim, join(root, 'a.pdf'));
  await writeConfined(root, join(root, 'a.pdf'), Buffer.from('new'));
  assert.equal(await readFile(victim, 'utf8'), 'untouched');
  assert.equal(await readFile(join(root, 'a.pdf'), 'utf8'), 'new');
  assert.equal((await lstat(join(root, 'a.pdf'))).isSymbolicLink(), false);
  await assert.rejects(writeConfined(root, join(outside, 'b.pdf'), Buffer.from('x')), { code: 'OUTSIDE_ROOT' });
  await symlink(outside, join(root, 'folder-link'));
  await assert.rejects(writeConfined(root, join(root, 'folder-link', 'b.pdf'), Buffer.from('x')), { code: 'OUTSIDE_ROOT' });
  await assert.rejects(readFile(join(outside, 'b.pdf')), { code: 'ENOENT' });
});

test('the plain command line still writes through a link, as it always did', async (t) => {
  const { root, outside } = await confinedFolders(t);
  delete process.env.OPEN_PRESS_ROOT;
  const victim = join(outside, 'victim.pdf');
  await writeFile(victim, 'old');
  await symlink(victim, join(root, 'a.pdf'));
  const code = await run([SMALL, join(root, 'a.pdf')], { out: () => {}, err: () => {} });
  assert.equal(code, 0);
  assert.equal((await readFile(victim)).toString('latin1', 0, 5), '%PDF-');
  assert.equal(await readlink(join(root, 'a.pdf')), victim);
});

test('a symbolic link loop is refused as outside the root, not shown as a raw error', async (t) => {
  const { root } = await confinedFolders(t);
  await symlink(join(root, 'loop-b'), join(root, 'loop-a'));
  await symlink(join(root, 'loop-a'), join(root, 'loop-b'));
  for (const args of [{ input: SMALL, output: 'loop-a/x.pdf' }, { input: 'loop-a', output: 'a.pdf' }]) {
    const result = await call(args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, 'OUTSIDE_ROOT');
    assert.match(result.structuredContent.error, /must be inside the folder the server is confined to/);
  }
});
