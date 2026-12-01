// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Runs the TrueType instructions of a font: the font program ('fpgm'), the control program ('prep') once per size,
// then the program of each glyph on its scaled outline. This is grid fitting: it moves the points of a glyph so
// that stems and heights fall on whole pixels. Written from the TrueType instruction set as Apple and Microsoft
// publish it. Distances are in 26.6 fixed point (64 units make one pixel), unit vectors in 2.14 fixed point.

import { RasterError } from './error.js';
import { TrueType } from './font.js';

/** A program that cannot be run: the whole font is then drawn without hinting. */
export class HintingUnsupported extends RasterError {}

/** The program of one glyph went wrong (a bad index, a stack that ran dry, too many steps): that glyph is drawn without hinting. */
class GlyphProgramError extends Error {}

const ONE = 64;
const UNIT = 0x4000;
/** How many instructions one program may run before it is taken to loop. */
const STEP_BUDGET = 400000;
/** How deep calls may nest. */
const CALL_DEPTH = 64;
const MAX_COMPOSITE_DEPTH = 6;
/** How many sizes of one font are kept. */
const MAX_SIZES = 64;

/** Which table of code is running. */
const FONT_PROGRAM = 1;
const CONTROL_PROGRAM = 2;
const GLYPH_PROGRAM = 3;

/** The flags of a part of a composite glyph that matter here. */
const ARGS_ARE_OFFSETS = 2;
const ROUND_OFFSETS_TO_GRID = 4;
const SCALED_COMPONENT_OFFSET = 0x800;
const UNSCALED_COMPONENT_OFFSET = 0x1000;

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @returns {number} a * b / c, rounded to the nearest whole number, halves away from zero. Zero when c is zero.
 */
function mulDiv(a, b, c) {
  if (c === 0) return 0;
  const sign = (a < 0) !== (b < 0) !== (c < 0) ? -1 : 1;
  const product = Math.abs(a) * Math.abs(b);
  const divisor = Math.abs(c);
  return sign * Math.floor((product + Math.floor(divisor / 2)) / divisor);
}

/** @param {number} value @returns {number} The value as a signed 32 bit number. */
const int32 = (value) => value | 0;

/**
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]} The unit vector along (x, y) in 2.14 fixed point. A zero vector is the x axis.
 */
function unitVector(x, y) {
  const length = Math.hypot(x, y);
  if (length === 0) return [UNIT, 0];
  return [Math.round((x / length) * UNIT), Math.round((y / length) * UNIT)];
}

/** The points of a glyph, or the twilight points that programs use as scratch space. */
class Zone {
  /** @param {number} count */
  constructor(count) {
    this.count = count;
    this.orgX = new Int32Array(count);
    this.orgY = new Int32Array(count);
    this.curX = new Int32Array(count);
    this.curY = new Int32Array(count);
    this.touched = new Uint8Array(count);
    this.on = new Uint8Array(count);
    /** The last point of each contour. @type {number[]} */
    this.ends = [];
  }
}

/** The state a program changes as it runs. */
class GraphicsState {
  constructor() {
    this.reset();
    this.autoFlip = true;
    this.cutIn = 68;
    this.deltaBase = 9;
    this.deltaShift = 3;
    this.minimumDistance = ONE;
    this.singleWidthCutIn = 0;
    this.singleWidthValue = 0;
    this.instructControl = 0;
  }

  /** What each glyph starts from, whatever the control program left. */
  reset() {
    this.rp0 = 0;
    this.rp1 = 0;
    this.rp2 = 0;
    this.zp0 = 1;
    this.zp1 = 1;
    this.zp2 = 1;
    this.loop = 1;
    this.projectionX = UNIT;
    this.projectionY = 0;
    this.dualX = UNIT;
    this.dualY = 0;
    this.freedomX = UNIT;
    this.freedomY = 0;
    this.period = ONE;
    this.phase = 0;
    this.threshold = ONE / 2;
    this.roundOff = false;
  }

  /** @returns {GraphicsState} A copy. */
  copy() {
    return Object.assign(new GraphicsState(), this);
  }
}

/** Where each instruction's data ends: how many bytes the instruction takes in the code. */
function instructionLength(code, at) {
  const opcode = code[at];
  if (opcode === 0x40) return 2 + (code[at + 1] ?? 0);
  if (opcode === 0x41) return 2 + 2 * (code[at + 1] ?? 0);
  if (opcode >= 0xb0 && opcode <= 0xb7) return 2 + (opcode - 0xb0);
  if (opcode >= 0xb8 && opcode <= 0xbf) return 1 + 2 * (opcode - 0xb8 + 1);
  return 1;
}

/** One font at one size: the control values, the storage and the twilight points the control program left. */
class SizeState {
  /**
   * @param {number[]} cvt
   * @param {number[]} storage
   * @param {Zone} twilight
   * @param {GraphicsState} state
   */
  constructor(cvt, storage, twilight, state) {
    this.cvt = cvt;
    this.storage = storage;
    this.twilight = twilight;
    this.state = state;
    /** True when the control program failed or switched glyph programs off. */
    this.unhinted = false;
    /** @type {Map<number, {contours: import('./font.js').ContourPoint[][]} | null>} */
    this.glyphs = new Map();
  }
}

/** Runs the instructions of one font. */
export class Hinter {
  /**
   * @param {TrueType} font
   */
  constructor(font) {
    this.font = font;
    /** True when the font's header asks for whole pixels per em: it is then fitted at a size rounded to a whole number. */
    this.forcesWholePixels = (font.bytes.readUInt16BE(font.tables.head + 16) & 8) !== 0;
    const { bytes, tables, tableLengths } = font;
    const slice = (tag) => (tables[tag] === undefined ? Buffer.alloc(0) : bytes.subarray(tables[tag], tables[tag] + tableLengths[tag]));
    this.fontProgram = slice('fpgm');
    this.controlProgram = slice('prep');
    const cvtBytes = slice('cvt ');
    /** The control values, in font units. */
    this.cvtUnits = [];
    for (let i = 0; i + 1 < cvtBytes.length; i += 2) this.cvtUnits.push(cvtBytes.readInt16BE(i));
    const maxp = tables.maxp;
    // A version 0.5 maxp has no limits; the defaults that follow are generous.
    const limit = (offset, fallback) => (tableLengths.maxp >= 32 ? bytes.readUInt16BE(maxp + offset) : fallback);
    this.twilightCount = limit(16, 16);
    this.storageCount = limit(18, 64);
    this.functionLimit = limit(20, 64);
    this.stackLimit = limit(24, 256) + 32;
    const hmtxCount = bytes.readUInt16BE(tables.hhea + 34);
    this.hmtxCount = hmtxCount;
    /** True when this font cannot be hinted at all. @type {string | null} */
    this.unsupported = tables.glyf === undefined ? 'no glyf table' : null;
    this.hasPrograms = this.fontProgram.length > 0 || this.controlProgram.length > 0;
    /** @type {Map<number, SizeState>} */
    this.sizes = new Map();
    this.functions = new Map();
    this.instructionDefinitions = new Map();
    this.fontProgramRun = false;
    this.steps = 0;
    /** How many glyphs fell back to the unhinted outline because their own program failed. */
    this.glyphFallbacks = 0;
  }

  // ---------- Reading what the font holds

  /** @param {number} glyph @returns {{advance: number, leftSideBearing: number}} */
  metricsOf(glyph) {
    const { bytes, tables } = this.font;
    const index = Math.min(glyph, this.hmtxCount - 1);
    const advance = bytes.readUInt16BE(tables.hmtx + index * 4);
    const bearingAt = glyph < this.hmtxCount ? tables.hmtx + glyph * 4 + 2 : tables.hmtx + this.hmtxCount * 4 + (glyph - this.hmtxCount) * 2;
    return { advance, leftSideBearing: bearingAt + 2 <= bytes.length ? bytes.readInt16BE(bearingAt) : 0 };
  }

  // ---------- Running programs

  /**
   * Runs the font program, once.
   * @throws {HintingUnsupported}
   */
  runFontProgram() {
    if (this.fontProgramRun) return;
    this.fontProgramRun = true;
    this.begin({ cvt: [], storage: new Array(this.storageCount).fill(0), twilight: new Zone(this.twilightCount) }, new GraphicsState());
    try {
      this.execute(this.fontProgram, FONT_PROGRAM);
    } catch (error) {
      this.functions.clear();
      this.instructionDefinitions.clear();
      throw error instanceof HintingUnsupported ? error : new HintingUnsupported(`font program failed: ${error.message}`);
    }
  }

  /**
   * @param {number} pixelsPerEm  The size in pixels per em, whole or not.
   * @returns {SizeState} The font at that size, after its control program.
   * @throws {HintingUnsupported}
   */
  sizeFor(pixelsPerEm) {
    let size = this.sizes.get(pixelsPerEm);
    if (size) return size;
    this.runFontProgram();
    const ppem = Math.round(pixelsPerEm);
    const scale = (pixelsPerEm * ONE) / this.font.unitsPerEm;
    const cvt = this.cvtUnits.map((value) => Math.round(value * scale));
    const twilight = new Zone(this.twilightCount);
    size = new SizeState(cvt, new Array(this.storageCount).fill(0), twilight, new GraphicsState());
    // Sizes come and go with the text on a page; a font that is drawn at very many of them starts again.
    if (this.sizes.size >= MAX_SIZES) this.sizes.clear();
    this.sizes.set(pixelsPerEm, size);
    this.ppem = ppem;
    this.scale = scale;
    this.begin(size, size.state);
    try {
      this.execute(this.controlProgram, CONTROL_PROGRAM);
    } catch (error) {
      if (error instanceof HintingUnsupported) throw error;
      // A control program that fails leaves the size without hinting, as the specification says of an error.
      size.unhinted = true;
    }
    if (size.state.instructControl & 1) size.unhinted = true;
    return size;
  }

  /**
   * Sets up the machine for a program.
   * @param {{cvt: number[], storage: number[], twilight: Zone}} values  What the program reads and writes.
   * @param {GraphicsState} state
   * @param {Zone} [glyphZone]
   */
  begin(values, state, glyphZone = new Zone(0)) {
    this.gs = state;
    this.cvt = values.cvt;
    this.storage = values.storage;
    this.zones = [values.twilight, glyphZone];
    this.stack = [];
    this.steps = 0;
    this.depth = 0;
    this.updateDot();
  }

  updateDot() {
    const { gs } = this;
    const dot = Math.round((gs.projectionX * gs.freedomX + gs.projectionY * gs.freedomY) / UNIT);
    this.freedomDotProjection = Math.abs(dot) < 0x400 ? UNIT : dot;
  }

  /** @param {string} message @returns {never} */
  fail(message) {
    throw new GlyphProgramError(message);
  }

  /** @returns {number} The top of the stack, removed. */
  pop() {
    if (this.stack.length === 0) this.fail('stack underflow');
    return this.stack.pop();
  }

  /** @param {number} value */
  push(value) {
    if (this.stack.length >= this.stackLimit) this.fail('stack overflow');
    this.stack.push(int32(value));
  }

  /**
   * @param {number} index
   * @param {number} zone  0 twilight, 1 glyph.
   * @returns {Zone} The zone, with the point checked to be inside.
   */
  pointIn(index, zone) {
    const z = this.zones[zone];
    if (index < 0 || index >= z.count) this.fail(`point ${index} out of range`);
    return z;
  }

  // ---------- Rounding

  /**
   * @param {number} distance  In 26.6.
   * @returns {number} The distance on the grid the round state describes.
   */
  round(distance) {
    const { period, phase, threshold, roundOff } = this.gs;
    if (roundOff) return distance;
    if (distance >= 0) {
      const value = distance - phase + threshold;
      const result = value - (((value % period) + period) % period) + phase;
      return result < 0 ? phase : result;
    }
    const value = -distance - phase + threshold;
    const result = -(value - (((value % period) + period) % period) + phase);
    return result > 0 ? -phase : result;
  }

  /**
   * SROUND and S45ROUND: the round state from a byte (period, phase and threshold, each in a bit field).
   * @param {number} selector
   * @param {boolean} diagonal  True for S45ROUND, whose grid is a diagonal's step.
   */
  setSuperRound(selector, diagonal) {
    const { gs } = this;
    const grid = diagonal ? (ONE * Math.SQRT2) / 2 : ONE;
    const period = [grid / 2, grid, grid * 2, grid][(selector >> 6) & 3];
    const phase = [0, period / 4, period / 2, (period * 3) / 4][(selector >> 4) & 3];
    const t = selector & 15;
    gs.period = Math.round(period);
    gs.phase = Math.round(phase);
    gs.threshold = Math.round(t === 0 ? period - 1 : ((t - 4) * period) / 8);
    gs.roundOff = false;
  }

  // ---------- Vectors and moving points

  /** @returns {number} dx, dy projected on the projection vector. */
  project(dx, dy) {
    const { gs } = this;
    return Math.floor((dx * gs.projectionX + dy * gs.projectionY + 0x2000) / UNIT);
  }

  /** @returns {number} dx, dy projected on the dual projection vector. */
  projectDual(dx, dy) {
    const { gs } = this;
    return Math.floor((dx * gs.dualX + dy * gs.dualY + 0x2000) / UNIT);
  }

  /**
   * Moves a point along the freedom vector so that its projection changes by a distance.
   * @param {Zone} zone
   * @param {number} index
   * @param {number} distance
   */
  move(zone, index, distance) {
    const { gs } = this;
    if (gs.freedomX !== 0) {
      zone.curX[index] += mulDiv(distance, gs.freedomX, this.freedomDotProjection);
      zone.touched[index] |= 1;
    }
    if (gs.freedomY !== 0) {
      zone.curY[index] += mulDiv(distance, gs.freedomY, this.freedomDotProjection);
      zone.touched[index] |= 2;
    }
  }

  /**
   * Moves a point by a vector, along the freedom vector's axes only.
   * @param {Zone} zone
   * @param {number} index
   * @param {number} dx
   * @param {number} dy
   * @param {boolean} touch
   */
  moveBy(zone, index, dx, dy, touch) {
    const { gs } = this;
    if (gs.freedomX !== 0) {
      zone.curX[index] += dx;
      if (touch) zone.touched[index] |= 1;
    }
    if (gs.freedomY !== 0) {
      zone.curY[index] += dy;
      if (touch) zone.touched[index] |= 2;
    }
  }

  /**
   * @param {Zone} zone
   * @param {number} index
   * @returns {[number, number]} How far the point has moved from its original place, along the projection vector, as the freedom vector's x and y.
   */
  displacement(zone, index) {
    const distance = this.project(zone.curX[index] - zone.orgX[index], zone.curY[index] - zone.orgY[index]);
    return [mulDiv(distance, this.gs.freedomX, this.freedomDotProjection), mulDiv(distance, this.gs.freedomY, this.freedomDotProjection)];
  }

  /**
   * SPVTL, SFVTL, SDPVTL: the vector along (or across) a line between two points.
   * @param {number} dx
   * @param {number} dy
   * @param {boolean} across
   * @returns {[number, number]}
   */
  lineVector(dx, dy, across) {
    let x = dx;
    let y = dy;
    if (x === 0 && y === 0) {
      x = UNIT;
      across = false;
    }
    if (across) {
      const c = y;
      y = x;
      x = -c;
    }
    return unitVector(x, y);
  }

  // ---------- The machine

  /**
   * Runs a block of code, from its start to its end or to ENDF.
   * @param {Buffer | Uint8Array} code
   * @param {number} range  Which table the code is from, to tell where a function is defined.
   * @returns {void}
   */
  execute(code, range) {
    if (this.depth >= CALL_DEPTH) this.fail('calls nested too deep');
    this.depth += 1;
    let ip = 0;
    const { stack } = this;
    // The code is checked as it runs: a jump out of the code ends the program in error.
    while (ip < code.length) {
      this.steps += 1;
      if (this.steps > STEP_BUDGET) this.fail('instruction budget used up');
      const opcode = code[ip];
      const length = instructionLength(code, ip);
      if (ip + length > code.length) this.fail('instruction runs past the end of the code');
      switch (true) {
        case opcode >= 0xb0 && opcode <= 0xb7:
          for (let i = 0; i <= opcode - 0xb0; i += 1) this.push(code[ip + 1 + i]);
          break;
        case opcode >= 0xb8 && opcode <= 0xbf:
          for (let i = 0; i <= opcode - 0xb8; i += 1) this.push((code[ip + 1 + 2 * i] << 8 | code[ip + 2 + 2 * i]) << 16 >> 16);
          break;
        case opcode >= 0xc0 && opcode <= 0xdf: this.moveDirectRelative(opcode); break;
        case opcode >= 0xe0: this.moveIndirectRelative(opcode); break;
        default: {
          switch (opcode) {
            case 0x40: for (let i = 0; i < code[ip + 1]; i += 1) this.push(code[ip + 2 + i]); break;
            case 0x41: for (let i = 0; i < code[ip + 1]; i += 1) this.push((code[ip + 2 + 2 * i] << 8 | code[ip + 3 + 2 * i]) << 16 >> 16); break;
            case 0x58: { // IF
              if (this.pop() === 0) ip = this.skipTo(code, ip, true);
              break;
            }
            case 0x1b: ip = this.skipTo(code, ip, false); break; // ELSE reached from the true branch
            case 0x59: break; // EIF
            case 0x1c: ip = this.jump(code, ip, this.pop()); continue; // JMPR
            case 0x78: { const condition = this.pop(); const offset = this.pop(); if (condition !== 0) { ip = this.jump(code, ip, offset); continue; } break; }
            case 0x79: { const condition = this.pop(); const offset = this.pop(); if (condition === 0) { ip = this.jump(code, ip, offset); continue; } break; }
            case 0x2c: ip = this.defineFunction(code, ip, range, false); continue;
            case 0x89: ip = this.defineFunction(code, ip, range, true); continue;
            case 0x2d: this.depth -= 1; return; // ENDF
            case 0x2b: this.callFunction(this.pop(), 1); break;
            case 0x2a: { const id = this.pop(); const times = this.pop(); this.callFunction(id, times); break; }
            default: this.simple(opcode, code, ip);
          }
        }
      }
      ip += length;
    }
    this.depth -= 1;
    void stack;
  }

  /**
   * @param {Buffer | Uint8Array} code
   * @param {number} ip  At an IF or an ELSE.
   * @param {boolean} stopAtElse  True when skipping a false IF, which resumes after the ELSE.
   * @returns {number} Where to continue: after the matching ELSE (or EIF), the last instruction of the skipped part.
   */
  skipTo(code, ip, stopAtElse) {
    let nesting = 1;
    let at = ip + instructionLength(code, ip);
    while (at < code.length) {
      const opcode = code[at];
      if (opcode === 0x58) nesting += 1;
      else if (opcode === 0x59) {
        nesting -= 1;
        if (nesting === 0) return at;
      } else if (opcode === 0x1b && nesting === 1 && stopAtElse) return at;
      at += instructionLength(code, at);
    }
    return this.fail('IF without EIF');
  }

  /** @returns {number} The position a jump of `offset` bytes from `ip` lands on, exactly, since the loop does not step after a jump. */
  jump(code, ip, offset) {
    const target = ip + offset;
    if (offset === 0 || target < 0 || target > code.length) this.fail('jump out of the code');
    return target;
  }

  /**
   * FDEF and IDEF: records the definition and moves past ENDF.
   * @returns {number} Where to continue.
   */
  defineFunction(code, ip, range, isInstruction) {
    const id = this.pop();
    let at = ip + 1;
    const start = at;
    while (at < code.length && code[at] !== 0x2d) {
      if (code[at] === 0x2c || code[at] === 0x89) this.fail('definition inside a definition');
      at += instructionLength(code, at);
    }
    if (at >= code.length) this.fail('definition without ENDF');
    const definition = { code, start, end: at };
    if (isInstruction) {
      if (id < 0 || id > 255) this.fail('instruction definition out of range');
      this.instructionDefinitions.set(id, definition);
    } else {
      if (range !== FONT_PROGRAM && range !== CONTROL_PROGRAM && !this.functions.has(id)) this.fail('function defined in a glyph');
      if (id < 0 || id >= Math.max(this.functionLimit, 64)) this.fail('function number out of range');
      this.functions.set(id, definition);
    }
    return at + 1;
  }

  /** @param {{code: Uint8Array, start: number, end: number}} definition */
  runDefinition(definition) {
    this.execute(definition.code.subarray(definition.start, definition.end + 1), CONTROL_PROGRAM);
  }

  /** @param {number} id @param {number} times */
  callFunction(id, times) {
    const definition = this.functions.get(id);
    if (!definition) this.fail(`call of function ${id}, which is not defined`);
    for (let i = 0; i < times; i += 1) this.runDefinition(definition);
  }

  /**
   * The instructions that do one thing and need no knowledge of the code around them.
   * @param {number} opcode
   * @param {Uint8Array} code
   * @param {number} ip
   */
  simple(opcode, code, ip) {
    const { gs } = this;
    const pop = () => this.pop();
    void code;
    void ip;
    switch (opcode) {
      case 0x00: case 0x01: { // SVTCA
        const x = opcode & 1;
        gs.projectionX = gs.dualX = gs.freedomX = x ? UNIT : 0;
        gs.projectionY = gs.dualY = gs.freedomY = x ? 0 : UNIT;
        this.updateDot();
        break;
      }
      case 0x02: case 0x03: { // SPVTCA
        const x = opcode & 1;
        gs.projectionX = gs.dualX = x ? UNIT : 0;
        gs.projectionY = gs.dualY = x ? 0 : UNIT;
        this.updateDot();
        break;
      }
      case 0x04: case 0x05: // SFVTCA
        gs.freedomX = opcode & 1 ? UNIT : 0;
        gs.freedomY = opcode & 1 ? 0 : UNIT;
        this.updateDot();
        break;
      case 0x06: case 0x07: case 0x08: case 0x09: { // SPVTL, SFVTL
        const first = pop(); // in zp2
        const second = pop(); // in zp1
        const z1 = this.pointIn(second, gs.zp1);
        const z2 = this.pointIn(first, gs.zp2);
        const [x, y] = this.lineVector(z1.curX[second] - z2.curX[first], z1.curY[second] - z2.curY[first], (opcode & 1) === 1);
        if (opcode < 0x08) {
          gs.projectionX = gs.dualX = x;
          gs.projectionY = gs.dualY = y;
        } else {
          gs.freedomX = x;
          gs.freedomY = y;
        }
        this.updateDot();
        break;
      }
      case 0x0a: { // SPVFS
        const y = pop() << 16 >> 16;
        const x = pop() << 16 >> 16;
        [gs.projectionX, gs.projectionY] = unitVector(x, y);
        gs.dualX = gs.projectionX;
        gs.dualY = gs.projectionY;
        this.updateDot();
        break;
      }
      case 0x0b: { // SFVFS
        const y = pop() << 16 >> 16;
        const x = pop() << 16 >> 16;
        [gs.freedomX, gs.freedomY] = unitVector(x, y);
        this.updateDot();
        break;
      }
      case 0x0c: this.push(gs.projectionX); this.push(gs.projectionY); break;
      case 0x0d: this.push(gs.freedomX); this.push(gs.freedomY); break;
      case 0x0e: gs.freedomX = gs.projectionX; gs.freedomY = gs.projectionY; this.updateDot(); break; // SFVTPV
      case 0x0f: this.intersect(); break;
      case 0x10: gs.rp0 = pop(); break;
      case 0x11: gs.rp1 = pop(); break;
      case 0x12: gs.rp2 = pop(); break;
      case 0x13: gs.zp0 = this.zoneNumber(pop()); break;
      case 0x14: gs.zp1 = this.zoneNumber(pop()); break;
      case 0x15: gs.zp2 = this.zoneNumber(pop()); break;
      case 0x16: gs.zp0 = gs.zp1 = gs.zp2 = this.zoneNumber(pop()); break;
      case 0x17: { const n = pop(); if (n < 0) this.fail('negative loop'); gs.loop = Math.min(n, 0xffff); break; }
      case 0x18: gs.period = ONE; gs.phase = 0; gs.threshold = ONE / 2; gs.roundOff = false; break; // RTG
      case 0x19: gs.period = ONE; gs.phase = ONE / 2; gs.threshold = ONE / 2; gs.roundOff = false; break; // RTHG
      case 0x1a: gs.minimumDistance = pop(); break; // SMD
      case 0x1d: gs.cutIn = pop(); break; // SCVTCI
      case 0x1e: gs.singleWidthCutIn = pop(); break; // SSWCI
      case 0x1f: gs.singleWidthValue = Math.round(pop() * this.scale); break; // SSW
      case 0x20: { const a = pop(); this.push(a); this.push(a); break; } // DUP
      case 0x21: pop(); break; // POP
      case 0x22: this.stack.length = 0; break; // CLEAR
      case 0x23: { const b = pop(); const a = pop(); this.push(b); this.push(a); break; } // SWAP
      case 0x24: this.push(this.stack.length); break; // DEPTH
      case 0x25: { // CINDEX
        const k = pop();
        if (k < 1 || k > this.stack.length) this.fail('CINDEX out of range');
        this.push(this.stack[this.stack.length - k]);
        break;
      }
      case 0x26: { // MINDEX
        const k = pop();
        if (k < 1 || k > this.stack.length) this.fail('MINDEX out of range');
        const [value] = this.stack.splice(this.stack.length - k, 1);
        this.stack.push(value);
        break;
      }
      case 0x27: { // ALIGNPTS
        const p2 = pop();
        const p1 = pop();
        const z1 = this.pointIn(p1, gs.zp1);
        const z0 = this.pointIn(p2, gs.zp0);
        const distance = Math.trunc(this.project(z0.curX[p2] - z1.curX[p1], z0.curY[p2] - z1.curY[p1]) / 2);
        this.move(z1, p1, distance);
        this.move(z0, p2, -distance);
        break;
      }
      case 0x29: { // UTP
        const p = pop();
        const z = this.pointIn(p, gs.zp0);
        let mask = 0xff;
        if (gs.freedomX !== 0) mask &= ~1;
        if (gs.freedomY !== 0) mask &= ~2;
        z.touched[p] &= mask;
        break;
      }
      case 0x2e: case 0x2f: { // MDAP
        const p = pop();
        const z = this.pointIn(p, gs.zp0);
        let distance = 0;
        if (opcode & 1) {
          const current = this.project(z.curX[p], z.curY[p]);
          distance = this.round(current) - current;
        }
        this.move(z, p, distance);
        gs.rp0 = gs.rp1 = p;
        break;
      }
      case 0x30: case 0x31: this.interpolateUntouched(opcode & 1); break; // IUP
      case 0x32: case 0x33: this.shiftPoints(opcode & 1); break; // SHP
      case 0x34: case 0x35: this.shiftContour(opcode & 1); break; // SHC
      case 0x36: case 0x37: this.shiftZone(opcode & 1); break; // SHZ
      case 0x38: { // SHPIX
        const amount = pop();
        const dx = mulDiv(amount, gs.freedomX, UNIT);
        const dy = mulDiv(amount, gs.freedomY, UNIT);
        this.repeat((p) => { const z = this.pointIn(p, gs.zp2); this.moveBy(z, p, dx, dy, true); });
        break;
      }
      case 0x39: this.interpolatePoints(); break; // IP
      case 0x3a: case 0x3b: { // MSIRP
        const distance = pop();
        const p = pop();
        const z1 = this.pointIn(p, gs.zp1);
        const z0 = this.pointIn(gs.rp0, gs.zp0);
        if (gs.zp1 === 0) {
          z1.orgX[p] = z0.orgX[gs.rp0];
          z1.orgY[p] = z0.orgY[gs.rp0];
          z1.curX[p] = z1.orgX[p];
          z1.curY[p] = z1.orgY[p];
        }
        const current = this.project(z1.curX[p] - z0.curX[gs.rp0], z1.curY[p] - z0.curY[gs.rp0]);
        this.move(z1, p, distance - current);
        gs.rp1 = gs.rp0;
        gs.rp2 = p;
        if (opcode & 1) gs.rp0 = p;
        break;
      }
      case 0x3c: { // ALIGNRP
        const z0 = this.pointIn(gs.rp0, gs.zp0);
        this.repeat((p) => {
          const z1 = this.pointIn(p, gs.zp1);
          this.move(z1, p, -this.project(z1.curX[p] - z0.curX[gs.rp0], z1.curY[p] - z0.curY[gs.rp0]));
        });
        break;
      }
      case 0x3d: gs.period = 32; gs.phase = 0; gs.threshold = 16; gs.roundOff = false; break; // RTDG
      case 0x3e: case 0x3f: { // MIAP
        const n = pop();
        const p = pop();
        if (n < 0 || n >= this.cvt.length) this.fail('MIAP control value out of range');
        const z = this.pointIn(p, gs.zp0);
        let distance = this.cvt[n];
        if (gs.zp0 === 0) {
          z.orgX[p] = mulDiv(distance, gs.freedomX, UNIT);
          z.orgY[p] = mulDiv(distance, gs.freedomY, UNIT);
          z.curX[p] = z.orgX[p];
          z.curY[p] = z.orgY[p];
        }
        const current = this.project(z.curX[p], z.curY[p]);
        if (opcode & 1) {
          if (Math.abs(distance - current) > gs.cutIn) distance = current;
          distance = this.round(distance);
        }
        this.move(z, p, distance - current);
        gs.rp0 = gs.rp1 = p;
        break;
      }
      case 0x42: { const value = pop(); const i = pop(); if (i < 0 || i >= this.storage.length) this.fail('WS out of range'); this.storage[i] = value; break; }
      case 0x43: { const i = pop(); if (i < 0 || i >= this.storage.length) this.fail('RS out of range'); this.push(this.storage[i]); break; }
      case 0x44: { const value = pop(); const i = pop(); if (i < 0 || i >= this.cvt.length) this.fail('WCVTP out of range'); this.cvt[i] = value; break; }
      case 0x45: { const i = pop(); if (i < 0 || i >= this.cvt.length) this.fail('RCVT out of range'); this.push(this.cvt[i]); break; }
      case 0x46: case 0x47: { // GC
        const p = pop();
        const z = this.pointIn(p, gs.zp2);
        this.push(opcode & 1 ? this.projectDual(z.orgX[p], z.orgY[p]) : this.project(z.curX[p], z.curY[p]));
        break;
      }
      case 0x48: { // SCFS
        const value = pop();
        const p = pop();
        const z = this.pointIn(p, gs.zp2);
        this.move(z, p, value - this.project(z.curX[p], z.curY[p]));
        if (gs.zp2 === 0) { z.orgX[p] = z.curX[p]; z.orgY[p] = z.curY[p]; }
        break;
      }
      case 0x49: case 0x4a: { // MD
        const k = pop();
        const l = pop();
        const z1 = this.pointIn(k, gs.zp1);
        const z0 = this.pointIn(l, gs.zp0);
        this.push(opcode === 0x49
          ? this.project(z0.curX[l] - z1.curX[k], z0.curY[l] - z1.curY[k])
          : this.projectDual(z0.orgX[l] - z1.orgX[k], z0.orgY[l] - z1.orgY[k]));
        break;
      }
      case 0x4b: this.push(this.ppem); break; // MPPEM
      case 0x4c: this.push(this.ppem); break; // MPS
      case 0x4d: gs.autoFlip = true; break;
      case 0x4e: gs.autoFlip = false; break;
      case 0x4f: pop(); break; // DEBUG
      case 0x50: { const b = pop(); const a = pop(); this.push(a < b ? 1 : 0); break; }
      case 0x51: { const b = pop(); const a = pop(); this.push(a <= b ? 1 : 0); break; }
      case 0x52: { const b = pop(); const a = pop(); this.push(a > b ? 1 : 0); break; }
      case 0x53: { const b = pop(); const a = pop(); this.push(a >= b ? 1 : 0); break; }
      case 0x54: { const b = pop(); const a = pop(); this.push(a === b ? 1 : 0); break; }
      case 0x55: { const b = pop(); const a = pop(); this.push(a !== b ? 1 : 0); break; }
      case 0x56: this.push(this.round(pop()) & 64 ? 1 : 0); break; // ODD
      case 0x57: this.push(this.round(pop()) & 64 ? 0 : 1); break; // EVEN
      case 0x5a: { const b = pop(); const a = pop(); this.push(a !== 0 && b !== 0 ? 1 : 0); break; }
      case 0x5b: { const b = pop(); const a = pop(); this.push(a !== 0 || b !== 0 ? 1 : 0); break; }
      case 0x5c: this.push(pop() === 0 ? 1 : 0); break;
      case 0x5d: case 0x71: case 0x72: this.deltaPoints(opcode === 0x5d ? 0 : opcode === 0x71 ? 16 : 32); break;
      case 0x5e: gs.deltaBase = pop(); break; // SDB
      case 0x5f: { const shift = pop(); if (shift < 0 || shift > 6) this.fail('SDS out of range'); gs.deltaShift = shift; break; }
      case 0x60: { const b = pop(); const a = pop(); this.push(a + b); break; }
      case 0x61: { const b = pop(); const a = pop(); this.push(a - b); break; }
      case 0x62: { const b = pop(); const a = pop(); if (b === 0) this.fail('division by zero'); this.push(Math.trunc((a * 64) / b)); break; }
      case 0x63: { const b = pop(); const a = pop(); this.push(mulDiv(a, b, 64)); break; }
      case 0x64: this.push(Math.abs(pop())); break;
      case 0x65: this.push(-pop()); break;
      case 0x66: this.push(Math.floor(pop() / 64) * 64); break;
      case 0x67: this.push(Math.ceil(pop() / 64) * 64); break;
      case 0x68: case 0x69: case 0x6a: case 0x6b: this.push(this.round(pop())); break;
      case 0x6c: case 0x6d: case 0x6e: case 0x6f: this.push(pop()); break;
      case 0x70: { const value = pop(); const i = pop(); if (i < 0 || i >= this.cvt.length) this.fail('WCVTF out of range'); this.cvt[i] = Math.round(value * this.scale); break; }
      case 0x73: case 0x74: case 0x75: this.deltaControlValues(opcode === 0x73 ? 0 : opcode === 0x74 ? 16 : 32); break;
      case 0x76: this.setSuperRound(pop(), false); break;
      case 0x77: this.setSuperRound(pop(), true); break;
      case 0x7a: gs.roundOff = true; break; // ROFF
      case 0x7c: gs.period = ONE; gs.phase = 0; gs.threshold = ONE - 1; gs.roundOff = false; break; // RUTG
      case 0x7d: gs.period = ONE; gs.phase = 0; gs.threshold = 0; gs.roundOff = false; break; // RDTG
      case 0x7e: pop(); break; // SANGW
      case 0x7f: pop(); break; // AA
      case 0x80: this.repeat((p) => { const z = this.pointIn(p, gs.zp0); z.on[p] ^= 1; }); break; // FLIPPT
      case 0x81: case 0x82: { // FLIPRGON, FLIPRGOFF
        const end = pop();
        const start = pop();
        const z = this.zones[1];
        if (start < 0 || end >= z.count || start > end + 1) this.fail('FLIPRG out of range');
        for (let p = start; p <= end; p += 1) z.on[p] = opcode === 0x81 ? 1 : 0;
        break;
      }
      case 0x85: pop(); break; // SCANCTRL
      case 0x86: case 0x87: { // SDPVTL
        const first = pop(); // in zp2
        const second = pop(); // in zp1
        const z1 = this.pointIn(second, gs.zp1);
        const z2 = this.pointIn(first, gs.zp2);
        [gs.dualX, gs.dualY] = this.lineVector(z1.orgX[second] - z2.orgX[first], z1.orgY[second] - z2.orgY[first], (opcode & 1) === 1);
        [gs.projectionX, gs.projectionY] = this.lineVector(z1.curX[second] - z2.curX[first], z1.curY[second] - z2.curY[first], (opcode & 1) === 1);
        this.updateDot();
        break;
      }
      case 0x88: this.push(this.getInfo(pop())); break;
      case 0x8a: { const c = pop(); const b = pop(); const a = pop(); this.push(b); this.push(c); this.push(a); break; } // ROLL
      case 0x8b: { const b = pop(); const a = pop(); this.push(Math.max(a, b)); break; }
      case 0x8c: { const b = pop(); const a = pop(); this.push(Math.min(a, b)); break; }
      case 0x8d: pop(); break; // SCANTYPE
      case 0x8e: { // INSTCTRL
        const selector = pop();
        const value = pop();
        if (selector >= 1 && selector <= 3) {
          const bit = 1 << (selector - 1);
          if (value !== 0 && value !== bit) break;
          gs.instructControl = (gs.instructControl & ~bit) | value;
        }
        break;
      }
      default: {
        const definition = this.instructionDefinitions.get(opcode);
        if (!definition) throw new HintingUnsupported(`instruction 0x${opcode.toString(16)}`);
        this.runDefinition(definition);
      }
    }
  }

  /** @param {number} n @returns {number} The zone number, checked. */
  zoneNumber(n) {
    if (n !== 0 && n !== 1) this.fail('zone pointer out of range');
    return n;
  }

  /** @param {number} selector @returns {number} What GETINFO says. */
  getInfo(selector) {
    let result = 0;
    // Bit 0 asks for the version of the interpreter: this one says 35, the version that grid-fits in both directions.
    if (selector & 1) result |= 35;
    return result;
  }

  /**
   * Runs `action` once for each of the loop count points that the stack holds, then resets the loop count.
   * @param {(point: number) => void} action
   */
  repeat(action) {
    const count = this.gs.loop;
    this.gs.loop = 1;
    for (let i = 0; i < count; i += 1) action(this.pop());
  }

  /** ISECT. */
  intersect() {
    const { gs } = this;
    const b1 = this.pop();
    const b0 = this.pop();
    const a1 = this.pop();
    const a0 = this.pop();
    const p = this.pop();
    const zp = this.pointIn(p, gs.zp2);
    const za = this.pointIn(Math.max(a0, a1), gs.zp1);
    this.pointIn(Math.min(a0, a1), gs.zp1);
    const zb = this.pointIn(Math.max(b0, b1), gs.zp0);
    this.pointIn(Math.min(b0, b1), gs.zp0);
    const dbx = zb.curX[b1] - zb.curX[b0];
    const dby = zb.curY[b1] - zb.curY[b0];
    const dax = za.curX[a1] - za.curX[a0];
    const day = za.curY[a1] - za.curY[a0];
    const dx = zb.curX[b0] - za.curX[a0];
    const dy = zb.curY[b0] - za.curY[a0];
    zp.touched[p] = 3;
    const discriminant = mulDiv(dax, -dby, 0x40) + mulDiv(day, dbx, 0x40);
    const dotProduct = mulDiv(dax, dbx, 0x40) + mulDiv(day, dby, 0x40);
    if (19 * Math.abs(discriminant) > Math.abs(dotProduct)) {
      const value = mulDiv(dx, -dby, 0x40) + mulDiv(dy, dbx, 0x40);
      zp.curX[p] = za.curX[a0] + mulDiv(value, dax, discriminant);
      zp.curY[p] = za.curY[a0] + mulDiv(value, day, discriminant);
    } else {
      // The lines are parallel: the point goes midway between their ends.
      zp.curX[p] = (za.curX[a0] + za.curX[a1] + zb.curX[b0] + zb.curX[b1]) >> 2;
      zp.curY[p] = (za.curY[a0] + za.curY[a1] + zb.curY[b0] + zb.curY[b1]) >> 2;
    }
  }

  /** IP: moves points so that they keep their place between two reference points. */
  interpolatePoints() {
    const { gs } = this;
    const z0 = this.pointIn(gs.rp1, gs.zp0);
    const z1 = this.pointIn(gs.rp2, gs.zp1);
    const originalSpan = this.projectDual(z1.orgX[gs.rp2] - z0.orgX[gs.rp1], z1.orgY[gs.rp2] - z0.orgY[gs.rp1]);
    const currentSpan = this.project(z1.curX[gs.rp2] - z0.curX[gs.rp1], z1.curY[gs.rp2] - z0.curY[gs.rp1]);
    this.repeat((p) => {
      const z = this.pointIn(p, gs.zp2);
      const originalDistance = this.projectDual(z.orgX[p] - z0.orgX[gs.rp1], z.orgY[p] - z0.orgY[gs.rp1]);
      const currentDistance = this.project(z.curX[p] - z0.curX[gs.rp1], z.curY[p] - z0.curY[gs.rp1]);
      const target = originalSpan === 0 ? originalDistance : mulDiv(originalDistance, currentSpan, originalSpan);
      this.move(z, p, target - currentDistance);
    });
  }

  /** SHP: moves points as the reference point moved. */
  shiftPoints(useRp1) {
    const { gs } = this;
    const [zone, reference] = useRp1 ? [gs.zp0, gs.rp1] : [gs.zp1, gs.rp2];
    const [dx, dy] = this.displacement(this.pointIn(reference, zone), reference);
    this.repeat((p) => this.moveBy(this.pointIn(p, gs.zp2), p, dx, dy, true));
  }

  /** SHC: moves a contour as the reference point moved. */
  shiftContour(useRp1) {
    const { gs } = this;
    const contour = this.pop();
    const [zone, reference] = useRp1 ? [gs.zp0, gs.rp1] : [gs.zp1, gs.rp2];
    const [dx, dy] = this.displacement(this.pointIn(reference, zone), reference);
    const z = this.zones[gs.zp2];
    let first = 0;
    let last;
    if (gs.zp2 === 0) { first = 0; last = z.count - 1; } else {
      if (contour < 0 || contour >= z.ends.length) this.fail('SHC contour out of range');
      first = contour === 0 ? 0 : z.ends[contour - 1] + 1;
      last = z.ends[contour];
    }
    for (let p = first; p <= last; p += 1) {
      if (gs.zp2 === zone && p === reference) continue;
      this.moveBy(z, p, dx, dy, false);
    }
  }

  /** SHZ: moves a whole zone as the reference point moved. */
  shiftZone(useRp1) {
    const { gs } = this;
    const zoneNumber = this.zoneNumber(this.pop());
    const [zone, reference] = useRp1 ? [gs.zp0, gs.rp1] : [gs.zp1, gs.rp2];
    const [dx, dy] = this.displacement(this.pointIn(reference, zone), reference);
    const z = this.zones[zoneNumber];
    // The four phantom points of a glyph are not moved.
    const count = zoneNumber === 1 ? z.count - 4 : z.count;
    for (let p = 0; p < count; p += 1) {
      if (zoneNumber === zone && p === reference) continue;
      this.moveBy(z, p, dx, dy, false);
    }
  }

  /**
   * DELTAP1, 2, 3.
   * @param {number} first  How many ppem steps above the delta base this instruction starts.
   */
  deltaPoints(first) {
    const { gs } = this;
    const pairs = this.pop();
    for (let i = 0; i < pairs; i += 1) {
      const p = this.pop();
      const arg = this.pop();
      const z = this.pointIn(p, gs.zp0);
      const ppem = gs.deltaBase + first + ((arg & 0xf0) >> 4);
      if (ppem !== this.ppem) continue;
      let steps = (arg & 0xf) - 8;
      if (steps >= 0) steps += 1;
      const amount = steps * (ONE >> gs.deltaShift);
      this.moveBy(z, p, mulDiv(amount, gs.freedomX, UNIT), mulDiv(amount, gs.freedomY, UNIT), true);
    }
  }

  /** DELTAC1, 2, 3. @param {number} first */
  deltaControlValues(first) {
    const { gs } = this;
    const pairs = this.pop();
    for (let i = 0; i < pairs; i += 1) {
      const index = this.pop();
      const arg = this.pop();
      if (index < 0 || index >= this.cvt.length) this.fail('DELTAC out of range');
      const ppem = gs.deltaBase + first + ((arg & 0xf0) >> 4);
      if (ppem !== this.ppem) continue;
      let steps = (arg & 0xf) - 8;
      if (steps >= 0) steps += 1;
      this.cvt[index] += steps * (ONE >> gs.deltaShift);
    }
  }

  /**
   * IUP: the untouched points of each contour follow the touched ones along an axis.
   * @param {number} xAxis  1 for x, 0 for y.
   */
  interpolateUntouched(xAxis) {
    const z = this.zones[1];
    const bit = xAxis ? 1 : 2;
    const org = xAxis ? z.orgX : z.orgY;
    const cur = xAxis ? z.curX : z.curY;
    let first = 0;
    for (const last of z.ends) {
      const count = last - first + 1;
      const touched = [];
      for (let p = first; p <= last; p += 1) if (z.touched[p] & bit) touched.push(p);
      if (touched.length === 1) {
        const shift = cur[touched[0]] - org[touched[0]];
        for (let p = first; p <= last; p += 1) if (p !== touched[0]) cur[p] += shift;
      } else if (touched.length > 1) {
        for (let t = 0; t < touched.length; t += 1) {
          const a = touched[t];
          const b = touched[(t + 1) % touched.length];
          // The points after a up to b, going round the contour.
          let o1 = org[a];
          let o2 = org[b];
          let c1 = cur[a];
          let c2 = cur[b];
          if (o1 > o2) [o1, o2, c1, c2] = [o2, o1, c2, c1];
          for (let p = a + 1 === first + count ? first : a + 1; p !== b; p = p + 1 === first + count ? first : p + 1) {
            const o = org[p];
            if (o <= o1) cur[p] = o + (c1 - o1);
            else if (o >= o2) cur[p] = o + (c2 - o2);
            else if (o1 === o2) cur[p] = c1;
            else cur[p] = c1 + mulDiv(o - o1, c2 - c1, o2 - o1);
          }
        }
      }
      first = last + 1;
    }
  }

  /** MDRP. @param {number} opcode */
  moveDirectRelative(opcode) {
    const { gs } = this;
    const p = this.pop();
    const z1 = this.pointIn(p, gs.zp1);
    const z0 = this.pointIn(gs.rp0, gs.zp0);
    let original = this.projectDual(z1.orgX[p] - z0.orgX[gs.rp0], z1.orgY[p] - z0.orgY[gs.rp0]);
    if (gs.singleWidthCutIn > 0 && Math.abs(original - gs.singleWidthValue) < gs.singleWidthCutIn) original = original >= 0 ? gs.singleWidthValue : -gs.singleWidthValue;
    let distance = opcode & 4 ? this.round(original) : original;
    if (opcode & 8) distance = original >= 0 ? Math.max(distance, gs.minimumDistance) : Math.min(distance, -gs.minimumDistance);
    const current = this.project(z1.curX[p] - z0.curX[gs.rp0], z1.curY[p] - z0.curY[gs.rp0]);
    this.move(z1, p, distance - current);
    gs.rp1 = gs.rp0;
    gs.rp2 = p;
    if (opcode & 16) gs.rp0 = p;
  }

  /** MIRP. @param {number} opcode */
  moveIndirectRelative(opcode) {
    const { gs } = this;
    const n = this.pop();
    const p = this.pop();
    if (n < -1 || n >= this.cvt.length) this.fail('MIRP control value out of range');
    const z1 = this.pointIn(p, gs.zp1);
    const z0 = this.pointIn(gs.rp0, gs.zp0);
    let cvtDistance = n === -1 ? 0 : this.cvt[n];
    if (gs.singleWidthCutIn > 0 && Math.abs(cvtDistance - gs.singleWidthValue) < gs.singleWidthCutIn) cvtDistance = cvtDistance >= 0 ? gs.singleWidthValue : -gs.singleWidthValue;
    if (gs.zp1 === 0) {
      z1.orgX[p] = z0.orgX[gs.rp0] + mulDiv(cvtDistance, gs.freedomX, UNIT);
      z1.orgY[p] = z0.orgY[gs.rp0] + mulDiv(cvtDistance, gs.freedomY, UNIT);
      z1.curX[p] = z1.orgX[p];
      z1.curY[p] = z1.orgY[p];
    }
    const original = this.projectDual(z1.orgX[p] - z0.orgX[gs.rp0], z1.orgY[p] - z0.orgY[gs.rp0]);
    const current = this.project(z1.curX[p] - z0.curX[gs.rp0], z1.curY[p] - z0.curY[gs.rp0]);
    if (gs.autoFlip && (original ^ cvtDistance) < 0) cvtDistance = -cvtDistance;
    let distance;
    if (opcode & 4) {
      if (gs.zp0 === gs.zp1 && Math.abs(cvtDistance - original) > gs.cutIn) cvtDistance = original;
      distance = this.round(cvtDistance);
    } else {
      distance = cvtDistance;
    }
    if (opcode & 8) distance = original >= 0 ? Math.max(distance, gs.minimumDistance) : Math.min(distance, -gs.minimumDistance);
    this.move(z1, p, distance - current);
    gs.rp1 = gs.rp0;
    gs.rp2 = p;
    if (opcode & 16) gs.rp0 = p;
  }

  /**
   * Runs a program on an empty glyph at one size and gives what it left. For tests of the instructions.
   * @param {Uint8Array} code
   * @param {number} [ppem]
   * @returns {{stack: number[], storage: number[], cvt: number[]}}
   * @throws {HintingUnsupported | Error} When the program uses an instruction this does not run, or goes wrong.
   */
  probe(code, ppem = 16) {
    const size = this.sizeFor(ppem);
    this.ppem = Math.round(ppem);
    this.scale = (ppem * ONE) / this.font.unitsPerEm;
    this.begin({ cvt: size.cvt.slice(), storage: size.storage.slice(), twilight: new Zone(size.twilight.count) }, size.state.copy());
    this.execute(code, CONTROL_PROGRAM);
    return { stack: this.stack.slice(), storage: this.storage, cvt: this.cvt };
  }

  // ---------- Glyphs

  /**
   * Loads a glyph scaled to the size, and runs its program.
   * @param {number} glyph
   * @param {SizeState} size
   * @param {number} depth
   * @returns {{x: Int32Array, y: Int32Array, on: Uint8Array, ends: number[], shift: number} | null} The points in 26.6 pixels, the contour ends, and the
   *   x of the first phantom point; null for a glyph with no outline.
   */
  loadGlyph(glyph, size, depth = 0) {
    if (depth > MAX_COMPOSITE_DEPTH) this.fail('composite glyphs nested too deep');
    const raw = this.font.rawGlyph(glyph);
    if (!raw) return null;
    const { scale } = this;
    const metrics = this.metricsOf(glyph);
    const phantoms = [
      [Math.round((raw.xMin - metrics.leftSideBearing) * scale), 0],
      [Math.round((raw.xMin - metrics.leftSideBearing + metrics.advance) * scale), 0],
      [0, 0],
      [0, 0],
    ].map(([x, y], i) => [i < 2 ? Math.round(x / ONE) * ONE : x, y]);
    let zone;
    if (!raw.composite) {
      const count = raw.xs.length;
      zone = new Zone(count + 4);
      for (let i = 0; i < count; i += 1) {
        zone.curX[i] = Math.round(raw.xs[i] * scale);
        zone.curY[i] = Math.round(raw.ys[i] * scale);
        zone.on[i] = raw.on[i] ? 1 : 0;
      }
      zone.ends = raw.ends.slice();
    } else {
      zone = this.assembleComposite(raw, size, depth);
    }
    const count = zone.count - 4;
    for (let i = 0; i < 4; i += 1) {
      zone.curX[count + i] = phantoms[i][0];
      zone.curY[count + i] = phantoms[i][1];
    }
    zone.orgX.set(zone.curX);
    zone.orgY.set(zone.curY);
    if (raw.instructions.length > 0 && !size.unhinted && !(size.state.instructControl & 1)) this.runGlyphProgram(raw.instructions, zone, size);
    return { x: zone.curX.subarray(0, count), y: zone.curY.subarray(0, count), on: zone.on.subarray(0, count), ends: zone.ends, shift: zone.curX[count] };
  }

  /**
   * @param {import('./font.js').RawGlyph & {composite: true}} raw
   * @param {SizeState} size
   * @param {number} depth
   * @returns {Zone} The points of all the parts, moved into place, with room for the four phantom points.
   */
  assembleComposite(raw, size, depth) {
    const { scale } = this;
    const xs = [];
    const ys = [];
    const on = [];
    const ends = [];
    for (const part of raw.parts) {
      const loaded = this.loadGlyph(part.glyph, size, depth + 1);
      if (!loaded) continue;
      const base = xs.length;
      const count = loaded.x.length;
      const px = [];
      const py = [];
      for (let i = 0; i < count; i += 1) {
        px.push(loaded.x[i] - loaded.shift);
        py.push(loaded.y[i]);
      }
      const transformed = part.xx !== 1 || part.xy !== 0 || part.yx !== 0 || part.yy !== 1;
      if (transformed) {
        for (let i = 0; i < count; i += 1) {
          const x = px[i];
          const y = py[i];
          px[i] = Math.round(part.xx * x + part.yx * y);
          py[i] = Math.round(part.xy * x + part.yy * y);
        }
      }
      let moveX;
      let moveY;
      if (part.flags & ARGS_ARE_OFFSETS) {
        moveX = part.first * scale;
        moveY = part.second * scale;
        // Whether a scaled part's offset is scaled with it: only when the font says so.
        if (transformed && part.flags & SCALED_COMPONENT_OFFSET && !(part.flags & UNSCALED_COMPONENT_OFFSET)) {
          const nx = Math.hypot(part.xx, part.xy);
          const ny = Math.hypot(part.yx, part.yy);
          moveX *= nx;
          moveY *= ny;
        }
        moveX = Math.round(moveX);
        moveY = Math.round(moveY);
        if (part.flags & ROUND_OFFSETS_TO_GRID) {
          moveX = Math.round(moveX / ONE) * ONE;
          moveY = Math.round(moveY / ONE) * ONE;
        }
      } else {
        // The part is placed by matching one of its points with one already placed.
        if (part.first >= base || part.second >= count) this.fail('composite glyph matches a point that is not there');
        moveX = xs[part.first] - px[part.second];
        moveY = ys[part.first] - py[part.second];
      }
      for (let i = 0; i < count; i += 1) {
        xs.push(px[i] + moveX);
        ys.push(py[i] + moveY);
        on.push(loaded.on[i]);
      }
      for (const end of loaded.ends) ends.push(end + base);
    }
    const zone = new Zone(xs.length + 4);
    zone.curX.set(xs);
    zone.curY.set(ys);
    zone.on.set(on);
    zone.ends = ends;
    return zone;
  }

  /**
   * @param {Uint8Array} instructions
   * @param {Zone} zone
   * @param {SizeState} size
   */
  runGlyphProgram(instructions, zone, size) {
    const state = size.state.copy();
    state.reset();
    // A glyph starts from the values the control program left, unless it asked for the defaults.
    if (size.state.instructControl & 2) Object.assign(state, new GraphicsState(), { instructControl: size.state.instructControl });
    // The glyph works on copies, so that one glyph cannot change what another reads.
    const twilight = new Zone(size.twilight.count);
    for (const key of ['orgX', 'orgY', 'curX', 'curY', 'touched', 'on']) twilight[key].set(size.twilight[key]);
    this.begin({ cvt: size.cvt.slice(), storage: size.storage.slice(), twilight }, state, zone);
    this.execute(instructions, GLYPH_PROGRAM);
  }

  /**
   * @param {number} glyph
   * @param {number} ppem  Pixels per em.
   * @returns {import('./font.js').ContourPoint[][] | null} The hinted contours in pixels (y up), or null when this glyph is not hinted.
   * @throws {HintingUnsupported} When the font as a whole cannot be hinted.
   */
  hintedContours(glyph, ppem) {
    if (this.unsupported) throw new HintingUnsupported(this.unsupported);
    try {
      return this.hintedContoursOf(glyph, ppem);
    } catch (error) {
      if (error instanceof HintingUnsupported) this.unsupported = error.message;
      throw error;
    }
  }

  /** @param {number} glyph @param {number} ppem @returns {import('./font.js').ContourPoint[][] | null} */
  hintedContoursOf(glyph, ppem) {
    const size = this.sizeFor(ppem);
    if (size.unhinted) return null;
    if (size.glyphs.has(glyph)) return size.glyphs.get(glyph);
    this.ppem = Math.round(ppem);
    this.scale = (ppem * ONE) / this.font.unitsPerEm;
    let contours = null;
    try {
      const loaded = this.loadGlyph(glyph, size);
      contours = [];
      if (loaded) {
        let first = 0;
        for (const last of loaded.ends) {
          const contour = [];
          for (let i = first; i <= last; i += 1) contour.push({ x: (loaded.x[i] - loaded.shift) / ONE, y: loaded.y[i] / ONE, on: loaded.on[i] === 1 });
          contours.push(contour);
          first = last + 1;
        }
      }
    } catch (error) {
      if (error instanceof HintingUnsupported) throw error;
      if (!(error instanceof GlyphProgramError)) throw error;
      this.glyphFallbacks += 1;
      contours = null;
    }
    size.glyphs.set(glyph, contours);
    return contours;
  }
}
