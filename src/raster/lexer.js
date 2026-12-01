// Marmalade Open Press, made by Marmalade (https://marmalade.family).
// Copyright (c) 2026 East Hill. MIT licence.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 East Hill

// Reads a content stream into operators and their operands. Written from the PDF specification (ISO 32000-1, 7.2, 7.3 and 7.8.2).

/**
 * An operand as the lexer gives it: a number, a boolean, null, a name as { name }, a string as a Buffer, an array
 * of operands, or a dictionary as { dict }.
 * @typedef {number | boolean | null | Buffer | {name: string} | {dict: Record<string, any>} | any[]} Operand
 */

/**
 * One operator with the operands written before it. An inline image comes as the operator 'BI', with its
 * dictionary in dict and its bytes in data.
 * @typedef {{op: string, args: Operand[], dict?: Record<string, Operand>, data?: Buffer}} Operation
 */

/** The white-space characters of PDF: null, tab, line feed, form feed, carriage return, space. */
const WHITE_SPACE = new Set([0, 9, 10, 12, 13, 32]);

/** The characters that end a token: ( ) < > [ ] { } / %. */
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

const isRegular = (byte) => !WHITE_SPACE.has(byte) && !DELIMITERS.has(byte);

/** What a backslash and a letter stand for inside a string: \n, \r, \t, \b, \f. */
const ESCAPES = new Map([[0x6e, 10], [0x72, 13], [0x74, 9], [0x62, 8], [0x66, 12]]);

/**
 * Reads a content stream, one operator at a time.
 * @param {Buffer} bytes  The content stream, with its filters already undone.
 * @returns {Generator<Operation>}
 */
export function* parseContent(bytes) {
  let at = 0;
  const end = bytes.length;

  const skipWhiteSpace = () => {
    while (at < end) {
      const byte = bytes[at];
      if (WHITE_SPACE.has(byte)) at += 1;
      else if (byte === 0x25) {
        // A comment runs to the end of its line.
        while (at < end && bytes[at] !== 10 && bytes[at] !== 13) at += 1;
      } else break;
    }
  };

  /** A string in round brackets, with its escapes undone. Brackets inside it that pair up are part of it. */
  const readString = () => {
    at += 1;
    let depth = 1;
    const out = [];
    while (at < end && depth > 0) {
      let byte = bytes[at];
      at += 1;
      if (byte === 0x5c) {
        byte = bytes[at];
        at += 1;
        if (ESCAPES.has(byte)) out.push(ESCAPES.get(byte));
        else if (byte >= 0x30 && byte <= 0x37) {
          // Up to three octal digits.
          let value = byte - 0x30;
          for (let i = 0; i < 2 && bytes[at] >= 0x30 && bytes[at] <= 0x37; i += 1) {
            value = value * 8 + bytes[at] - 0x30;
            at += 1;
          }
          out.push(value & 255);
        } else if (byte === 13) {
          // A backslash at the end of a line joins the two lines.
          if (bytes[at] === 10) at += 1;
        } else if (byte !== 10) out.push(byte);
      } else if (byte === 0x28) {
        depth += 1;
        out.push(byte);
      } else if (byte === 0x29) {
        depth -= 1;
        if (depth > 0) out.push(byte);
      } else out.push(byte);
    }
    return Buffer.from(out);
  };

  /** A string in angle brackets: pairs of hexadecimal digits, the last one padded with 0. */
  const readHexString = () => {
    at += 1;
    let digits = '';
    while (at < end && bytes[at] !== 0x3e) {
      const byte = bytes[at];
      at += 1;
      if (!WHITE_SPACE.has(byte)) digits += String.fromCharCode(byte);
    }
    at += 1;
    if (digits.length % 2) digits += '0';
    return Buffer.from(digits, 'hex');
  };

  /** A name, with each #xx read as the character it stands for. */
  const readName = () => {
    at += 1;
    let text = '';
    while (at < end && isRegular(bytes[at])) {
      if (bytes[at] === 0x23 && at + 2 < end) {
        text += String.fromCharCode(parseInt(bytes.toString('latin1', at + 1, at + 3), 16));
        at += 3;
      } else {
        text += String.fromCharCode(bytes[at]);
        at += 1;
      }
    }
    return { name: text };
  };

  /** The next object: an operand, or an operator as { op }. */
  const readObject = () => {
    skipWhiteSpace();
    const byte = bytes[at];
    if (byte === 0x2f) return readName();
    if (byte === 0x28) return readString();
    if (byte === 0x3c) {
      if (bytes[at + 1] !== 0x3c) return readHexString();
      at += 2;
      const dict = {};
      for (;;) {
        skipWhiteSpace();
        if (bytes[at] === 0x3e) {
          at += 2;
          break;
        }
        if (at >= end) break;
        const key = readName();
        dict[key.name] = readObject();
      }
      return { dict };
    }
    if (byte === 0x5b) {
      at += 1;
      const items = [];
      for (;;) {
        skipWhiteSpace();
        if (bytes[at] === 0x5d || at >= end) {
          at += 1;
          break;
        }
        items.push(readObject());
      }
      return items;
    }
    const start = at;
    while (at < end && isRegular(bytes[at])) at += 1;
    if (at === start) {
      // A delimiter that starts nothing here, such as a stray bracket: stepped over.
      at += 1;
      return null;
    }
    const word = bytes.toString('latin1', start, at);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return parseFloat(word);
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return { op: word };
  };

  /** An inline image, from after BI to after EI. */
  const readInlineImage = () => {
    const dict = {};
    for (;;) {
      skipWhiteSpace();
      const key = readObject();
      if (key && key.op === 'ID') break;
      if (!key || !key.name) {
        if (at >= end) break;
        continue;
      }
      dict[key.name] = readObject();
    }
    // One white-space character follows ID, then the bytes of the image.
    at += 1;
    // The image ends at an EI that has white space before it and white space, or the end, after it.
    let endOfImage = at;
    for (;;) {
      endOfImage = bytes.indexOf('EI', endOfImage, 'latin1');
      if (endOfImage < 0) {
        endOfImage = end;
        break;
      }
      if (WHITE_SPACE.has(bytes[endOfImage - 1]) && (endOfImage + 2 >= end || WHITE_SPACE.has(bytes[endOfImage + 2]))) break;
      endOfImage += 2;
    }
    const data = bytes.subarray(at, Math.max(at, endOfImage - 1));
    at = Math.min(end, endOfImage + 2);
    return { op: 'BI', args: [], dict, data };
  };

  let args = [];
  for (;;) {
    skipWhiteSpace();
    if (at >= end) break;
    const object = readObject();
    const isOperator = object && typeof object === 'object' && 'op' in object && !Array.isArray(object);
    if (!isOperator) {
      args.push(object);
    } else if (object.op === 'BI') {
      yield readInlineImage();
      args = [];
    } else {
      yield { op: object.op, args };
      args = [];
    }
  }
}
