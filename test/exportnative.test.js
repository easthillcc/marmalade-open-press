// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// exportAs with the native engine, which is the default: the three formats with no Ghostscript and no other
// program, what a page keeps and what becomes pixels, what is refused, and a page drawn in bands.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { exportAs } from '../src/export.js';
import { readStream } from '../src/pdf.js';
import { writeTiff } from '../src/raster/tiff.js';
import { ENGINES, engineOf, rasterisePageForTiff, rasterisePageNative } from '../src/rasterisenative.js';
import { PRODUCER } from '../src/version.js';
import { hasGhostscript, withoutGhostscript } from './helpers/ghostscript.js';
import { OPAQUE, VEILED, childProcessesDuring, cmykPixels, newerThanPdf13, profile, tiffTags, twoPages, x4Of } from './helpers/native.js';

const n = (text) => PDFName.of(text);
const load = (bytes) => PDFDocument.load(bytes, { updateMetadata: false });
const infoOf = (doc) => doc.context.lookup(doc.context.trailerInfo.Info, PDFDict);
const text = (dict, key) => dict.lookup(n(key)).decodeText();
const WAY_OUT = "Use Ghostscript for this file: --engine ghostscript on the command line, engine: 'ghostscript' in the library and the tool.";

/** Sets an environment variable until the test ends. */
function withVariable(t, name, value) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

/** The only image a flattened page names. */
function imageOf(doc, pageIndex) {
  const images = doc.getPages()[pageIndex].node.Resources().lookup(n('XObject'), PDFDict).values().map((ref) => doc.context.lookup(ref));
  assert.equal(images.length, 1);
  return images[0];
}

test('the engines are native, which is the default, and ghostscript', () => {
  assert.deepEqual(ENGINES, ['native', 'ghostscript']);
  assert.equal(engineOf(), 'native');
  assert.equal(engineOf('ghostscript'), 'ghostscript');
});

test('every format is written with the default engine when Ghostscript is absent, and no other program is started', async (t) => {
  withoutGhostscript(t);
  const pdf = await twoPages();
  const results = {};
  const started = await childProcessesDuring(async () => {
    for (const format of ['x1a', 'x3', 'tiff']) results[format] = await exportAs(pdf, format, { dpi: 100 });
  });
  assert.equal(started, 0);
  for (const format of ['x1a', 'x3', 'tiff']) {
    assert.equal(results[format].report.engine, 'native', format);
    assert.equal(results[format].report.ghostscript, null, format);
    assert.equal(results[format].files.length, format === 'tiff' ? 2 : 1, format);
  }
  // The counter does count: one program started is one counted.
  assert.equal(await childProcessesDuring(() => promisify(execFile)(process.execPath, ['--version'])), 1);
});

test('x1a keeps the page without transparency as it was, and makes the page with transparency one image', async () => {
  const source = await twoPages();
  const { files, report } = await exportAs(source, 'x1a');
  assert.equal(files.length, 1);
  const doc = await load(files[0]);
  const info = infoOf(doc);
  assert.equal(text(info, 'GTS_PDFXVersion'), 'PDF/X-1:2001');
  assert.equal(text(info, 'GTS_PDFXConformance'), 'PDF/X-1a:2001');
  assert.equal(doc.getTitle(), 'Fixture');
  assert.equal(doc.getCreator(), 'A test');
  assert.equal(doc.getProducer(), PRODUCER);
  const intent = doc.catalog.lookup(n('OutputIntents')).lookup(0, PDFDict);
  assert.equal(text(intent, 'OutputConditionIdentifier'), profile.description);
  assert.ok(readStream(intent.lookup(n('DestOutputProfile'))).equals(profile.bytes));

  const [first, second] = doc.getPages();
  for (const page of [first, second]) {
    assert.deepEqual(page.getMediaBox(), { x: 0, y: 0, width: 144, height: 72 });
    assert.ok(Math.abs(page.getTrimBox().x - (3 * 72) / 25.4) < 1e-4);
  }
  // The first page is the same text and vectors, to the byte: nothing was redrawn.
  assert.equal(readStream(first.node.Contents()).toString('latin1'), OPAQUE);
  const font = first.node.Resources().lookup(n('Font'), PDFDict).lookup(n('F1'), PDFDict);
  assert.equal(font.lookup(n('Subtype')), n('Type3'));
  assert.equal(first.node.Resources().has(n('XObject')), false);
  // The second page is one CMYK image of the whole page at 300 dpi, and nothing else.
  assert.equal(second.node.Resources().has(n('Font')), false);
  const image = imageOf(doc, 1);
  assert.equal(image.dict.lookup(n('Width')).asNumber(), 600);
  assert.equal(image.dict.lookup(n('Height')).asNumber(), 300);
  assert.equal(image.dict.lookup(n('ColorSpace')), n('DeviceCMYK'));
  assert.equal(image.dict.lookup(n('BitsPerComponent')).asNumber(), 8);
  assert.equal(readStream(image).length, 600 * 300 * 4);
  assert.match(readStream(second.node.Contents()).toString('latin1'), /^q 144 0 0 72 0 0 cm \/Im0 Do Q$/);

  assert.deepEqual(report, {
    format: 'x1a',
    pages: 2,
    dpi: 300,
    engine: 'native',
    ghostscript: null,
    transparency: [{ page: 1, kinds: [] }, { page: 2, kinds: ['opacity'] }],
    pixels: [
      { page: 1, flattened: false, share: 0, textLost: false, imagesAdded: 0 },
      { page: 2, flattened: true, share: 1, textLost: true, imagesAdded: 1 },
    ],
  });
});

test('the image of a flattened page holds the inks of the page: black on its own plate, the veil mixed in', async () => {
  const { files } = await exportAs(await twoPages(), 'x1a', { dpi: 100 });
  const doc = await load(files[0]);
  const pixels = readStream(imageOf(doc, 1));
  const inksAt = (x, y) => [...pixels.subarray((y * 200 + x) * 4, (y * 200 + x) * 4 + 4)];
  // Half black under half-opaque magenta: half the magenta, a quarter black, no cyan and no yellow.
  assert.deepEqual(inksAt(20, 50), [0, 128, 0, 64]);
  // Bare paper under the veil.
  assert.deepEqual(inksAt(190, 10), [0, 128, 0, 0]);
});

test('x3 is a PDF/X-3, flattened at the resolution asked for', async () => {
  const { files, report } = await exportAs(await twoPages(), 'x3', { dpi: 150 });
  const doc = await load(files[0]);
  const info = infoOf(doc);
  assert.equal(text(info, 'GTS_PDFXVersion'), 'PDF/X-3:2002');
  assert.equal(info.has(n('GTS_PDFXConformance')), false);
  assert.equal(report.format, 'x3');
  assert.equal(report.dpi, 150);
  assert.deepEqual(report.pixels.map((page) => page.flattened), [false, true]);
  const image = imageOf(doc, 1);
  assert.equal(image.dict.lookup(n('Width')).asNumber(), 300);
  assert.equal(image.dict.lookup(n('Height')).asNumber(), 150);
});

test('x1a and x3 are PDF 1.3: the header, a classic cross-reference table, and no key or filter that came later', async () => {
  const source = await twoPages();
  // The scanner does see what is newer, in the PDF/X-4 it starts from.
  const inSource = await newerThanPdf13(source);
  for (const expected of ['header %PDF-1.6', 'key /ca', 'key /Metadata']) assert.ok(inSource.includes(expected), `${expected} in ${inSource}`);
  for (const format of ['x1a', 'x3']) {
    const { files } = await exportAs(source, format, { dpi: 72 });
    assert.equal(Buffer.from(files[0].subarray(0, 8)).toString('latin1'), '%PDF-1.3');
    assert.deepEqual(await newerThanPdf13(files[0]), [], format);
  }
});

test('what PDF 1.3 does not know is taken out of a page that keeps its text, and nothing else changes', async () => {
  // A page as Chromium writes them: a neutral graphics state, a transparency group that nothing needs, a profile on its colours.
  const pdf = await x4Of((doc) => {
    const icc = doc.context.register(doc.context.flateStream(profile.bytes, { N: 4 }));
    return [{
      content: '/G0 gs /CS0 cs 0 0 0 0.5 scn 0 0 72 72 re f BT /F1 10 Tf 80 30 Td (a) Tj ET',
      resources: { ExtGState: { G0: { ca: 1, CA: 1, BM: 'Normal', SMask: 'None' } }, ColorSpace: { CS0: [n('ICCBased'), icc] } },
    }];
  });
  const { files, report } = await exportAs(pdf, 'x1a');
  assert.deepEqual(report.pixels, [{ page: 1, flattened: false, share: 0, textLost: false, imagesAdded: 0 }]);
  assert.deepEqual(await newerThanPdf13(files[0]), []);
  const [page] = (await load(files[0])).getPages();
  const resources = page.node.Resources();
  // In PDF/X-1a the profile of four inks is the press itself: DeviceCMYK, with the same numbers.
  assert.equal(resources.lookup(n('ColorSpace'), PDFDict).lookup(n('CS0')), n('DeviceCMYK'));
  assert.deepEqual(resources.lookup(n('ExtGState'), PDFDict).lookup(n('G0'), PDFDict).keys(), []);
  assert.match(readStream(page.node.Contents()).toString('latin1'), /Tj ET$/);
  // PDF/X-3 allows a profile on a colour, so it stays.
  const x3 = await load((await exportAs(pdf, 'x3')).files[0]);
  assert.ok(x3.getPages()[0].node.Resources().lookup(n('ColorSpace'), PDFDict).lookup(n('CS0')) instanceof Object);
  assert.notEqual(x3.getPages()[0].node.Resources().lookup(n('ColorSpace'), PDFDict).lookup(n('CS0')), n('DeviceCMYK'));
});

/** Two pages: a blend mode on the first, and on the second only the plain group Chromium then wraps a page in. */
const BLEND_THEN_PLAIN_GROUP = (doc) => {
  const form = doc.context.register(doc.context.flateStream('0 0 0 1 k 0 0 20 20 re f', {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20], Group: { Type: 'Group', S: 'Transparency', I: true },
  }));
  return [
    { content: '/G0 gs 0 0.5 1 0 k 0 0 72 72 re f BT /F1 10 Tf 80 30 Td (a) Tj ET', resources: { ExtGState: { G0: { BM: 'Multiply' } } } },
    { content: '/Fm0 Do 0 0 0 1 k BT /F1 10 Tf 80 30 Td (a) Tj ET', resources: { XObject: { Fm0: form } } },
  ];
};

for (const engine of ENGINES) {
  test(`a page with only a plain transparency group keeps its text beside a page that is flattened (${engine})`, { skip: engine === 'ghostscript' && !hasGhostscript }, async () => {
    const { files, report } = await exportAs(await x4Of(BLEND_THEN_PLAIN_GROUP), 'x1a', { dpi: 72, engine });
    assert.deepEqual(report.transparency, [{ page: 1, kinds: ['blend mode'] }, { page: 2, kinds: [] }]);
    assert.deepEqual(report.pixels.map((page) => [page.flattened, page.textLost]), [[true, true], [false, false]]);
    assert.deepEqual(await newerThanPdf13(files[0]), []);
    const [, second] = (await load(files[0])).getPages();
    assert.ok(second.node.Resources().has(n('Font')), 'the second page still has its font');
  });
}

test('tiff is one CMYK TIFF per page: the profile inside, the resolution, this tool alone as the software, black on its own plate', async (t) => {
  withoutGhostscript(t);
  const { files, report } = await exportAs(await twoPages(), 'tiff', { dpi: 100 });
  assert.equal(files.length, 2);
  for (const file of files) {
    const meta = await sharp(file).metadata();
    assert.equal(meta.format, 'tiff');
    assert.equal(meta.space, 'cmyk');
    assert.equal(meta.channels, 4);
    assert.equal(meta.depth, 'uchar');
    assert.deepEqual([meta.width, meta.height, meta.density, meta.resolutionUnit], [200, 100, 100, 'inch']);
    assert.ok(Buffer.from(meta.icc).equals(profile.bytes));
    const tags = tiffTags(file);
    assert.deepEqual(tags.get(259), [8], 'Deflate compression');
    assert.deepEqual([tags.get(282), tags.get(283), tags.get(296)], [[100], [100], [2]], '100 dots per inch each way');
    assert.equal(tags.get(305), PRODUCER, 'the Software tag names this tool alone');
  }
  const first = await cmykPixels(files[0]);
  // The middle of the half-black square: black only, at one half. The bar of the letter: the same black. Bare paper on the right.
  assert.deepEqual(first.inksAt(20, 50), [0, 0, 0, 128]);
  assert.deepEqual(first.inksAt(190, 10), [0, 0, 0, 0]);
  // The letter a is a bar from 80 to 85 pt across and 30 to 37 pt up: a pixel well inside it is the same black.
  assert.deepEqual(first.inksAt(114, 53), [0, 0, 0, 128]);
  const second = await cmykPixels(files[1]);
  assert.deepEqual(second.inksAt(20, 50), [0, 128, 0, 64]);
  assert.deepEqual(report, {
    format: 'tiff',
    pages: 2,
    dpi: 100,
    engine: 'native',
    ghostscript: null,
    transparency: [{ page: 1, kinds: [] }, { page: 2, kinds: ['opacity'] }],
    pixels: [],
  });
});

test('full black is full black on the black plate and nothing on the others, and each ink keeps its plate', async () => {
  const inks = ['0 0 0 1', '1 0 0 0', '0 1 0 0', '0 0 1 0', '0.2 0 0 0', '0 0 0 0'];
  const pdf = await x4Of(inks.map((ink) => ({ content: `${ink} k 0 0 144 72 re f` })));
  const { files } = await exportAs(pdf, 'tiff', { dpi: 72 });
  const expected = [[0, 0, 0, 255], [255, 0, 0, 0], [0, 255, 0, 0], [0, 0, 255, 0], [51, 0, 0, 0], [0, 0, 0, 0]];
  for (const [index, file] of files.entries()) {
    const { data } = await cmykPixels(file);
    for (let at = 0; at < data.length; at += 4) assert.deepEqual([...data.subarray(at, at + 4)], expected[index], `page ${index + 1}`);
  }
});

test('two fills that touch show no pale seam along their shared edge', async () => {
  // Two rectangles of the same magenta meet at 35.7 pt, which is inside a pixel at 300 dpi. Smoothed shapes would leave a paler line there.
  const pdf = await x4Of([{ content: '0 1 0 0 k 0 0 35.7 36 re f 35.7 0 36.3 36 re f', size: [72, 36] }]);
  const [tiff] = (await exportAs(pdf, 'tiff')).files;
  const { data, width, height } = await cmykPixels(tiff);
  assert.deepEqual([width, height], [300, 150]);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) assert.equal(data[(y * width + x) * 4 + 1], 255, `pixel ${x},${y}`);
  }
});

test('a feature the engine does not draw is refused with the feature, the page and the way out, in every format', async () => {
  // The second page shows a word in a font that is not embedded, under a veil.
  const pdf = await x4Of(async (doc) => {
    const helvetica = await doc.embedFont(StandardFonts.Helvetica);
    return [{ content: OPAQUE }, { content: `BT /F2 10 Tf 80 30 Td (Hi) Tj ET ${VEILED.content}`, resources: { ...VEILED.resources, Font: { F2: helvetica.ref } } }];
  });
  for (const format of ['x1a', 'x3', 'tiff']) {
    await assert.rejects(exportAs(pdf, format, { dpi: 72 }), (error) => {
      assert.equal(error.name, 'OpenPressError');
      assert.equal(error.code, 'RASTER_UNSUPPORTED');
      assert.ok(error.message.startsWith(`Page 2: font of type Type1 is not supported by the native engine. ${WAY_OUT}`), error.message);
      assert.equal(error.message.includes('\n'), false);
      return true;
    }, format);
  }
  // For a PDF the message also says why the page had to be drawn.
  await assert.rejects(exportAs(pdf, 'x1a', { dpi: 72 }), { message: `Page 2: font of type Type1 is not supported by the native engine. ${WAY_OUT} (Page 2 had to become an image: transparency (opacity).)` });
});

test('other refusals name what they are: overprint, a colour still in RGB, a mesh shading', async () => {
  const cases = [
    [{ content: '/G0 gs 0 0 0 1 k 0 0 72 72 re f', resources: { ExtGState: { G0: { ca: 0.5, OP: true } } } }, 'overprint'],
    [{ content: `${VEILED.content} 1 0 0 rg 0 0 10 10 re f`, resources: VEILED.resources }, 'RGB colour (Open Press converts every colour to CMYK; this file still holds RGB)'],
    [{ content: `${VEILED.content} /Sh0 sh`, resources: { ...VEILED.resources, Shading: { Sh0: { ShadingType: 4, ColorSpace: 'DeviceCMYK' } } } }, 'shading type 4 (mesh shadings)'],
  ];
  for (const [page, feature] of cases) {
    await assert.rejects(exportAs(await x4Of([page]), 'tiff', { dpi: 72 }), { code: 'RASTER_UNSUPPORTED', message: `Page 1: ${feature} is not supported by the native engine. ${WAY_OUT}` });
  }
});

test('a page without transparency that PDF 1.3 cannot hold is drawn, and a refusal then says why it was drawn', async () => {
  // A font with no font file cannot stay in a PDF/X file, so the page goes to the rasteriser, which has no outlines for it either.
  const pdf = await x4Of(async (doc) => {
    const helvetica = await doc.embedFont(StandardFonts.Helvetica);
    return [{ content: 'BT /F2 10 Tf 80 30 Td (Hi) Tj ET', resources: { Font: { F2: helvetica.ref } } }];
  });
  await assert.rejects(exportAs(pdf, 'x1a', { dpi: 72 }), {
    code: 'RASTER_UNSUPPORTED',
    message: `Page 1: font of type Type1 is not supported by the native engine. ${WAY_OUT} (Page 1 had to become an image: cannot be written as PDF 1.3 here: font without a descriptor.)`,
  });
});

test('a failure the engine did not foresee is not called a feature, and still gives the page and the way out', async () => {
  // A line with no point before it: no writer makes this, and the path has nowhere to start.
  const pdf = await x4Of([{ content: `10 10 l S ${VEILED.content}`, resources: VEILED.resources }]);
  await assert.rejects(exportAs(pdf, 'tiff', { dpi: 72 }), (error) => {
    assert.equal(error.code, 'RASTER_UNSUPPORTED');
    assert.match(error.message, /^Page 1: the native engine could not draw this page \(.+\)\. Use Ghostscript for this file: /);
    return true;
  });
});

test('an engine that is not one is refused before any work, and the option wins over the variable', async (t) => {
  const pdf = await twoPages();
  await assert.rejects(exportAs(new Uint8Array([1, 2, 3]), 'x1a', { engine: 'gs' }), { code: 'INVALID_OPTION', message: 'The engine is one of native, ghostscript.' });
  await assert.rejects(exportAs(new Uint8Array([1, 2, 3]), 'x4', { engine: '' }), { code: 'INVALID_OPTION', message: 'The engine is one of native, ghostscript.' });

  withoutGhostscript(t);
  withVariable(t, 'OPEN_PRESS_ENGINE', 'ghostscript');
  // The variable is the default: Ghostscript is asked for, and it is not there.
  await assert.rejects(exportAs(pdf, 'x1a'), { code: 'GHOSTSCRIPT_MISSING' });
  // The option wins.
  assert.equal((await exportAs(pdf, 'x1a', { engine: 'native', dpi: 72 })).report.engine, 'native');

  process.env.OPEN_PRESS_ENGINE = 'gs';
  await assert.rejects(exportAs(pdf, 'tiff'), { code: 'INVALID_OPTION', message: 'OPEN_PRESS_ENGINE is one of native, ghostscript.' });
  // x4 uses no engine, so the variable is not read for it.
  assert.equal((await exportAs(pdf, 'x4')).report.engine, null);
  process.env.OPEN_PRESS_ENGINE = '';
  assert.equal((await exportAs(pdf, 'tiff', { dpi: 72 })).report.engine, 'native');
});

/** A page whose drawing crosses every band: a gradient, a veil, a slanted stroke, a clipped fill and letters. */
const BUSY = {
  content: [
    '/Sh0 sh',
    'q 10 5 120 60 re W n 0.3 0 0 0 k 0 0 144 72 re f Q',
    '2 w 0 0 0 1 K 5 5 m 139 67 l S',
    'BT /F1 30 Tf 20 20 Td (aaa) Tj ET',
    '/G0 gs 0 1 0 0 k 30 0 60 72 re f',
  ].join(' '),
  resources: {
    ExtGState: { G0: { ca: 0.5 } },
    Shading: { Sh0: { ShadingType: 2, ColorSpace: 'DeviceCMYK', Coords: [0, 0, 144, 72], Function: { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [1, 0, 0.5, 0], N: 1 }, Extend: [true, true] } },
  },
};

/** Limits that make even a small page a very large one: it is drawn in bands of a few rows. */
const SMALL_BANDS = { wholePagePixels: 1000, bandPixels: 2000 };

test('a very large page is drawn in bands, and its TIFF has the same pixels as the page drawn whole', async () => {
  const pdf = await x4Of([BUSY]);
  const whole = await rasterisePageForTiff(pdf, 0, 300);
  const banded = await rasterisePageForTiff(pdf, 0, 300, SMALL_BANDS);
  assert.equal(whole.strips, undefined);
  assert.equal(banded.data, undefined);
  assert.equal(banded.rowsPerStrip, 3);
  assert.equal(banded.strips.length, 100);
  const tags = tiffTags(writeTiff({ ...banded, dpi: 300, profile: profile.bytes, software: PRODUCER }));
  assert.deepEqual([tags.get(278), tags.get(273).length, tags.get(279).length], [[3], 100, 100], 'strips of 3 rows');
  assert.deepEqual([banded.width, banded.height], [600, 300]);
  const tiff = (page) => writeTiff({ ...page, dpi: 300, profile: profile.bytes, software: PRODUCER });
  const wholePixels = await cmykPixels(tiff(whole));
  const bandedPixels = await cmykPixels(tiff(banded));
  assert.deepEqual([bandedPixels.width, bandedPixels.height], [600, 300]);
  assert.ok(bandedPixels.data.equals(wholePixels.data));
  assert.ok(Buffer.from(whole.data).equals(wholePixels.data), 'what sharp reads back is what was drawn');
  // The page is not blank, and not one flat colour.
  assert.ok(new Set(wholePixels.data).size > 50);
});

test('a very large page that becomes an image is compressed band by band, and holds the same pixels', async () => {
  const pdf = await x4Of([BUSY]);
  const whole = await rasterisePageNative(pdf, 0, 300);
  const banded = await rasterisePageNative(pdf, 0, 300, SMALL_BANDS);
  assert.equal(banded.cmyk, undefined);
  assert.deepEqual([banded.width, banded.height], [whole.width, whole.height]);
  assert.ok(inflateSync(banded.flate).equals(Buffer.from(whole.cmyk)));
});

test('a refusal in a band is the same refusal', async () => {
  const pdf = await x4Of([{ content: `${VEILED.content} 1 0 0 rg 0 0 10 10 re f`, resources: VEILED.resources }]);
  for (const draw of [rasterisePageForTiff, rasterisePageNative]) {
    await assert.rejects(draw(pdf, 0, 300, SMALL_BANDS), { code: 'RASTER_UNSUPPORTED', message: /^Page 1: RGB colour / });
  }
});
