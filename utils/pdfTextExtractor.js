/**
 * Pure-JavaScript, self-contained PDF text extractor for React Native / Expo.
 * Runs 100% locally on-device with zero external network calls or native dependencies.
 * Supports:
 * - Uncompressed & FlateDecode (zlib / raw deflate) streams + PNG/TIFF predictors
 * - ASCIIHexDecode & ASCII85Decode stream filters
 * - Classic xref tables, PDF 1.5+ /Type /XRef streams, and /ObjStm object streams
 * - Font /ToUnicode CMaps (beginbfchar / beginbfrange), WinAnsiEncoding, MacRomanEncoding, /Differences
 * - Nested /Pages trees and /XObject /Subtype /Form streams
 */

const PDF_WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const PDF_DELIMITERS = new Set([
  0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25,
]); // ()<>[]{}/%

// Fixed Huffman tables for RFC 1951 DEFLATE
const FIXED_LIT_LENGTHS = (() => {
  const arr = new Uint8Array(288);
  for (let i = 0; i <= 143; i++) arr[i] = 8;
  for (let i = 144; i <= 255; i++) arr[i] = 9;
  for (let i = 256; i <= 279; i++) arr[i] = 7;
  for (let i = 280; i <= 287; i++) arr[i] = 8;
  return arr;
})();

const FIXED_DIST_LENGTHS = (() => {
  const arr = new Uint8Array(32);
  arr.fill(5);
  return arr;
})();

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];
const CL_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

function buildHuffmanTable(lengths) {
  const maxBits = Math.max(0, ...lengths);
  if (maxBits === 0) return { counts: [0], symbols: [], maxBits: 0 };

  const counts = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) counts[lengths[i]]++;
  }

  const offsets = new Int32Array(maxBits + 1);
  let total = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    offsets[bits] = total;
    total += counts[bits];
  }

  const symbols = new Int32Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      symbols[offsets[len]++] = sym;
    }
  }

  return { counts, symbols, maxBits };
}

const FIXED_LIT_TABLE = buildHuffmanTable(FIXED_LIT_LENGTHS);
const FIXED_DIST_TABLE = buildHuffmanTable(FIXED_DIST_LENGTHS);

function inflateRaw(src, startOffset = 0) {
  let bytePos = startOffset;
  let bitBuf = 0;
  let bitCount = 0;

  const needBits = (n) => {
    while (bitCount < n) {
      if (bytePos >= src.length) {
        throw new Error('Unexpected end of deflate stream');
      }
      bitBuf |= src[bytePos++] << bitCount;
      bitCount += 8;
    }
  };

  const readBits = (n) => {
    if (n === 0) return 0;
    needBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  };

  const decodeSymbol = (table) => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code |= readBits(1);
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error('Invalid Huffman code in deflate stream');
  };

  let out = new Uint8Array(Math.max(256, src.length * 3));
  let outLen = 0;

  const ensureCapacity = (extra) => {
    if (outLen + extra <= out.length) return;
    let newSize = out.length * 2;
    while (newSize < outLen + extra) newSize *= 2;
    const next = new Uint8Array(newSize);
    next.set(out.subarray(0, outLen));
    out = next;
  };

  let bfinal = 0;
  do {
    bfinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      // Uncompressed block
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > src.length) {
        throw new Error('Truncated stored block');
      }
      const len = src[bytePos] | (src[bytePos + 1] << 8);
      const nlen = src[bytePos + 2] | (src[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) {
        throw new Error('Invalid stored block length');
      }
      if (bytePos + len > src.length) {
        throw new Error('Truncated stored block payload');
      }
      ensureCapacity(len);
      out.set(src.subarray(bytePos, bytePos + len), outLen);
      outLen += len;
      bytePos += len;
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT_TABLE;
      let distTable = FIXED_DIST_TABLE;

      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;

        const clLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) {
          clLengths[CL_ORDER[i]] = readBits(3);
        }
        const clTable = buildHuffmanTable(clLengths);

        const totalCodes = hlit + hdist;
        const allLengths = new Uint8Array(totalCodes);
        let idx = 0;
        while (idx < totalCodes) {
          const sym = decodeSymbol(clTable);
          if (sym < 16) {
            allLengths[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error('Invalid repeat code');
            const repeat = 3 + readBits(2);
            const prev = allLengths[idx - 1];
            for (let r = 0; r < repeat && idx < totalCodes; r++) {
              allLengths[idx++] = prev;
            }
          } else if (sym === 17) {
            const repeat = 3 + readBits(3);
            idx += repeat;
          } else if (sym === 18) {
            const repeat = 11 + readBits(7);
            idx += repeat;
          }
        }
        litTable = buildHuffmanTable(allLengths.subarray(0, hlit));
        distTable = buildHuffmanTable(allLengths.subarray(hlit));
      }

      while (true) {
        const sym = decodeSymbol(litTable);
        if (sym < 256) {
          ensureCapacity(1);
          out[outLen++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx >= LEN_BASE.length) {
            throw new Error('Invalid length symbol');
          }
          const length = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
          const distSym = decodeSymbol(distTable);
          if (distSym >= DIST_BASE.length) {
            throw new Error('Invalid distance symbol');
          }
          const distance = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (distance > outLen) {
            throw new Error('Invalid back-reference distance');
          }
          ensureCapacity(length);
          for (let i = 0; i < length; i++) {
            out[outLen] = out[outLen - distance];
            outLen++;
          }
        }
      }
    } else {
      throw new Error('Invalid DEFLATE block type');
    }
  } while (!bfinal);

  return out.subarray(0, outLen);
}

function inflateZlib(src) {
  if (!src || src.length === 0) return new Uint8Array(0);
  if (src.length >= 2) {
    const cmf = src[0];
    const flg = src[1];
    const isZlib = (cmf & 0x0f) === 8 && (((cmf << 8) | flg) % 31 === 0);
    if (isZlib) {
      let offset = 2;
      if (flg & 0x20) offset += 4; // FDICT
      try {
        return inflateRaw(src, offset);
      } catch {
        // Fall back to raw deflate if header check matched by coincidence
      }
    }
  }
  return inflateRaw(src, 0);
}

function decodeAsciiHex(src) {
  const nibbles = [];
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    if (b === 0x3e) break; // '>'
    if (b >= 0x30 && b <= 0x39) nibbles.push(b - 0x30);
    else if (b >= 0x41 && b <= 0x46) nibbles.push(b - 0x37);
    else if (b >= 0x61 && b <= 0x66) nibbles.push(b - 0x57);
  }
  if (nibbles.length % 2 === 1) nibbles.push(0);
  const out = new Uint8Array(nibbles.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = (nibbles[i * 2] << 4) | nibbles[i * 2 + 1];
  }
  return out;
}

function decodeAscii85(src) {
  const out = [];
  const tuple = [];
  for (let i = 0; i < src.length; i++) {
    const b = src[i];
    if (PDF_WHITESPACE.has(b)) continue;
    if (b === 0x7e && src[i + 1] === 0x3e) break; // '~>'
    if (b === 0x7a && tuple.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (b >= 0x21 && b <= 0x75) {
      tuple.push(b - 0x21);
      if (tuple.length === 5) {
        let val = 0;
        for (let k = 0; k < 5; k++) val = val * 85 + tuple[k];
        out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
        tuple.length = 0;
      }
    }
  }
  if (tuple.length > 1) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let val = 0;
    for (let k = 0; k < 5; k++) val = val * 85 + tuple[k];
    for (let k = 0; k < count - 1; k++) {
      out.push((val >>> (24 - k * 8)) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function applyPngPredictor(data, predictor, columns, colors = 1, bpc = 8) {
  if (predictor < 10) return data;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBytes = Math.ceil((columns * colors * bpc) / 8);
  const stride = rowBytes + 1;
  if (stride <= 1 || data.length < stride) return data;

  const rowCount = Math.floor(data.length / stride);
  const out = new Uint8Array(rowCount * rowBytes);

  for (let r = 0; r < rowCount; r++) {
    const srcOff = r * stride;
    const dstOff = r * rowBytes;
    const filterType = data[srcOff];

    for (let c = 0; c < rowBytes; c++) {
      const raw = data[srcOff + 1 + c];
      const left = c >= bpp ? out[dstOff + c - bpp] : 0;
      const up = r > 0 ? out[dstOff - rowBytes + c] : 0;
      const upLeft = r > 0 && c >= bpp ? out[dstOff - rowBytes + c - bpp] : 0;

      let val = raw;
      if (filterType === 1) {
        val = (raw + left) & 0xff;
      } else if (filterType === 2) {
        val = (raw + up) & 0xff;
      } else if (filterType === 3) {
        val = (raw + ((left + up) >> 1)) & 0xff;
      } else if (filterType === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + pr) & 0xff;
      }
      out[dstOff + c] = val;
    }
  }
  return out;
}

function bytesToLatin1(bytes, start = 0, end = bytes.length) {
  const chunkSize = 8192;
  let result = '';
  for (let i = start; i < end; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, end));
    result += String.fromCharCode(...slice);
  }
  return result;
}

// WinAnsiEncoding (cp1252) differences from 0x80-0x9F
const WIN_ANSI_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
};

// MacRomanEncoding high bytes 0x80-0xFF
const MAC_ROMAN_HIGH = [
  0x00c4, 0x00c5, 0x00c7, 0x00c9, 0x00d1, 0x00d6, 0x00dc, 0x00e1,
  0x00e0, 0x00e2, 0x00e4, 0x00e3, 0x00e5, 0x00e7, 0x00e9, 0x00e8,
  0x00ea, 0x00eb, 0x00ed, 0x00ec, 0x00ee, 0x00ef, 0x00f1, 0x00f3,
  0x00f2, 0x00f4, 0x00f6, 0x00f5, 0x00fa, 0x00f9, 0x00fb, 0x00fc,
  0x2020, 0x00b0, 0x00a2, 0x00a3, 0x00a7, 0x2022, 0x00b6, 0x00df,
  0x00ae, 0x00a9, 0x2122, 0x00b4, 0x00a8, 0x2260, 0x00c6, 0x00d8,
  0x221e, 0x00b1, 0x2264, 0x2265, 0x00a5, 0x00b5, 0x2202, 0x2211,
  0x220f, 0x03c0, 0x222b, 0x00aa, 0x00ba, 0x03a9, 0x00e6, 0x00f8,
  0x00bf, 0x00a1, 0x00ac, 0x221a, 0x0192, 0x2248, 0x2206, 0x00ab,
  0x00bb, 0x2026, 0x00a0, 0x00c0, 0x00c3, 0x00d5, 0x0152, 0x0153,
  0x2013, 0x2014, 0x201c, 0x201d, 0x2018, 0x2019, 0x00f7, 0x25ca,
  0x00ff, 0x0178, 0x2044, 0x20ac, 0x2039, 0x203a, 0xfb01, 0xfb02,
  0x2021, 0x00b7, 0x201a, 0x201e, 0x2030, 0x00c2, 0x00ca, 0x00c1,
  0x00cb, 0x00c8, 0x00cd, 0x00ce, 0x00cf, 0x00cc, 0x00d3, 0x00d4,
  0xf8ff, 0x00d2, 0x00da, 0x00db, 0x00d9, 0x0131, 0x02c6, 0x02dc,
  0x00af, 0x02d8, 0x02d9, 0x02da, 0x00b8, 0x02dd, 0x02db, 0x02c7,
];

const GLYPH_TO_UNICODE = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$',
  percent: '%', ampersand: '&', quotesingle: "'", parenleft: '(', parenright: ')',
  asterisk: '*', plus: '+', comma: ',', hyphen: '-', period: '.', slash: '/',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?',
  at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^',
  underscore: '_', grave: '`', braceleft: '{', bar: '|', braceright: '}',
  asciitilde: '~', bullet: '\u2022', endash: '\u2013', emdash: '\u2014',
  quoteleft: '\u2018', quoteright: '\u2019', quotedblleft: '\u201c', quotedblright: '\u201d',
  ellipsis: '\u2026', Euro: '\u20ac', fi: 'fi', fl: 'fl',
  Gbreve: '\u011e', gbreve: '\u011f', Scedilla: '\u015e', scedilla: '\u015f',
  Idotaccent: '\u0130', dotlessi: '\u0131', Ccedilla: '\u00c7', ccedilla: '\u00e7',
  Odieresis: '\u00d6', odieresis: '\u00f6', Udieresis: '\u00dc', udieresis: '\u00fc',
  Schwa: '\u018f', schwa: '\u0259', uni018F: '\u018f', uni0259: '\u0259',
};

function decodeUtf16Be(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    if (code === 0) continue;
    out += String.fromCharCode(code);
  }
  return out;
}

function decodeHexToUtf16(hexStr) {
  const clean = hexStr.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  if (bytes.length === 1) return String.fromCharCode(bytes[0]);
  return decodeUtf16Be(bytes);
}

function parseToUnicodeCMap(cmapBytes) {
  const text = bytesToLatin1(cmapBytes);
  const map = new Map();
  let codeByteLen = 1;

  // Detect codespace range byte width
  const csMatch = text.match(/begincodespacerange([\s\S]*?)endcodespacerange/);
  if (csMatch) {
    const hexMatch = csMatch[1].match(/<([0-9a-fA-F]+)>/);
    if (hexMatch) {
      codeByteLen = Math.max(1, Math.ceil(hexMatch[1].length / 2));
    }
  }

  // Parse beginbfchar ... endbfchar
  const bfcharRegex = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRegex.exec(text)) !== null) {
    const pairRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p;
    while ((p = pairRegex.exec(m[1])) !== null) {
      const srcCode = parseInt(p[1], 16);
      if (p[1].length > 2 && codeByteLen < 2) {
        codeByteLen = Math.ceil(p[1].length / 2);
      }
      const dst = decodeHexToUtf16(p[2]);
      if (dst) map.set(srcCode, dst);
    }
  }

  // Parse beginbfrange ... endbfrange
  const bfrangeRegex = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRegex.exec(text)) !== null) {
    const block = m[1];
    // Array form: <start> <end> [<d1> <d2> ...]
    const arrRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[([^\]]+)\]/g;
    let a;
    while ((a = arrRegex.exec(block)) !== null) {
      const start = parseInt(a[1], 16);
      const end = parseInt(a[2], 16);
      if (a[1].length > 2 && codeByteLen < 2) {
        codeByteLen = Math.ceil(a[1].length / 2);
      }
      const items = a[3].match(/<([0-9a-fA-F]+)>/g) || [];
      for (let i = 0; i < items.length && start + i <= end; i++) {
        const dst = decodeHexToUtf16(items[i].slice(1, -1));
        if (dst) map.set(start + i, dst);
      }
    }

    // Sequential form: <start> <end> <dstStart>
    const seqRegex = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let s;
    while ((s = seqRegex.exec(block)) !== null) {
      const start = parseInt(s[1], 16);
      const end = parseInt(s[2], 16);
      if (s[1].length > 2 && codeByteLen < 2) {
        codeByteLen = Math.ceil(s[1].length / 2);
      }
      const count = Math.min(end - start + 1, 4096);
      const dstBase = parseInt(s[3], 16);
      for (let i = 0; i < count; i++) {
        const codePoint = dstBase + i;
        if (codePoint > 0) {
          map.set(start + i, String.fromCodePoint(codePoint));
        }
      }
    }
  }

  return { map, codeByteLen };
}

class PdfReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.len = bytes.length;
    this.xref = new Map(); // objNum -> { type: 'uncompressed', offset } | { type: 'compressed', stmNum, index }
    this.objCache = new Map();
    this.objStmCache = new Map();
    this.trailer = null;
    this.encrypted = false;
  }

  readByte(pos) {
    return pos >= 0 && pos < this.len ? this.bytes[pos] : -1;
  }

  skipWsAndComments(pos) {
    while (pos < this.len) {
      const b = this.bytes[pos];
      if (PDF_WHITESPACE.has(b)) {
        pos++;
      } else if (b === 0x25) {
        // '%'
        while (pos < this.len && this.bytes[pos] !== 0x0a && this.bytes[pos] !== 0x0d) {
          pos++;
        }
      } else {
        break;
      }
    }
    return pos;
  }

  readWord(pos) {
    pos = this.skipWsAndComments(pos);
    const start = pos;
    while (
      pos < this.len &&
      !PDF_WHITESPACE.has(this.bytes[pos]) &&
      !PDF_DELIMITERS.has(this.bytes[pos])
    ) {
      pos++;
    }
    return { word: bytesToLatin1(this.bytes, start, pos), nextPos: pos };
  }

  parseObject(pos) {
    pos = this.skipWsAndComments(pos);
    if (pos >= this.len) return { value: null, nextPos: pos };

    const b = this.bytes[pos];

    // Dictionary << ... >> or Hex String < ... >
    if (b === 0x3c) {
      if (this.bytes[pos + 1] === 0x3c) {
        return this.parseDict(pos);
      }
      return this.parseHexString(pos);
    }

    // Array [ ... ]
    if (b === 0x5b) {
      return this.parseArray(pos);
    }

    // Literal String ( ... )
    if (b === 0x28) {
      return this.parseLiteralString(pos);
    }

    // Name /...
    if (b === 0x2f) {
      return this.parseName(pos);
    }

    // Number, boolean, null, or indirect reference (N G R)
    const { word, nextPos } = this.readWord(pos);
    if (word === 'true') return { value: true, nextPos };
    if (word === 'false') return { value: false, nextPos };
    if (word === 'null') return { value: null, nextPos };

    if (/^[+-]?\d+$/.test(word)) {
      const numVal = parseInt(word, 10);
      // Check for indirect reference: N G R
      const p1 = this.skipWsAndComments(nextPos);
      const w2 = this.readWord(p1);
      if (/^\d+$/.test(w2.word)) {
        const p2 = this.skipWsAndComments(w2.nextPos);
        const w3 = this.readWord(p2);
        if (w3.word === 'R') {
          return {
            value: { __type: 'ref', num: numVal, gen: parseInt(w2.word, 10) },
            nextPos: w3.nextPos,
          };
        }
      }
      return { value: numVal, nextPos };
    }

    if (/^[+-]?(\d*\.\d+|\d+\.?)$/.test(word)) {
      return { value: parseFloat(word), nextPos };
    }

    return { value: { __type: 'op', name: word }, nextPos };
  }

  parseName(pos) {
    pos++; // skip '/'
    const start = pos;
    while (
      pos < this.len &&
      !PDF_WHITESPACE.has(this.bytes[pos]) &&
      !PDF_DELIMITERS.has(this.bytes[pos])
    ) {
      pos++;
    }
    const raw = bytesToLatin1(this.bytes, start, pos);
    const decoded = raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
    return { value: decoded, nextPos: pos };
  }

  parseLiteralString(pos) {
    pos++; // skip '('
    const out = [];
    let depth = 1;
    while (pos < this.len && depth > 0) {
      const b = this.bytes[pos++];
      if (b === 0x28) {
        depth++;
        out.push(b);
      } else if (b === 0x29) {
        depth--;
        if (depth > 0) out.push(b);
      } else if (b === 0x5c) {
        // '\'
        if (pos >= this.len) break;
        const esc = this.bytes[pos++];
        if (esc === 0x6e) out.push(0x0a);
        else if (esc === 0x72) out.push(0x0d);
        else if (esc === 0x74) out.push(0x09);
        else if (esc === 0x62) out.push(0x08);
        else if (esc === 0x66) out.push(0x0c);
        else if (esc === 0x0d) {
          if (this.bytes[pos] === 0x0a) pos++;
        } else if (esc === 0x0a) {
          // line continuation
        } else if (esc >= 0x30 && esc <= 0x37) {
          let oct = esc - 0x30;
          for (let k = 0; k < 2 && pos < this.len; k++) {
            const next = this.bytes[pos];
            if (next >= 0x30 && next <= 0x37) {
              oct = (oct << 3) | (next - 0x30);
              pos++;
            } else {
              break;
            }
          }
          out.push(oct & 0xff);
        } else {
          out.push(esc);
        }
      } else {
        out.push(b);
      }
    }
    return { value: { __type: 'str', bytes: new Uint8Array(out) }, nextPos: pos };
  }

  parseHexString(pos) {
    pos++; // skip '<'
    const nibbles = [];
    while (pos < this.len) {
      const b = this.bytes[pos++];
      if (b === 0x3e) break; // '>'
      if (b >= 0x30 && b <= 0x39) nibbles.push(b - 0x30);
      else if (b >= 0x41 && b <= 0x46) nibbles.push(b - 0x37);
      else if (b >= 0x61 && b <= 0x66) nibbles.push(b - 0x57);
    }
    if (nibbles.length % 2 === 1) nibbles.push(0);
    const out = new Uint8Array(nibbles.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = (nibbles[i * 2] << 4) | nibbles[i * 2 + 1];
    }
    return { value: { __type: 'str', bytes: out }, nextPos: pos };
  }

  parseArray(pos) {
    pos++; // skip '['
    const items = [];
    while (pos < this.len) {
      pos = this.skipWsAndComments(pos);
      if (pos >= this.len || this.bytes[pos] === 0x5d) {
        if (this.bytes[pos] === 0x5d) pos++;
        break;
      }
      const parsed = this.parseObject(pos);
      items.push(parsed.value);
      if (parsed.nextPos <= pos) break;
      pos = parsed.nextPos;
    }
    return { value: items, nextPos: pos };
  }

  parseDict(pos) {
    pos += 2; // skip '<<'
    const dict = {};
    while (pos < this.len) {
      pos = this.skipWsAndComments(pos);
      if (pos >= this.len) break;
      if (this.bytes[pos] === 0x3e && this.bytes[pos + 1] === 0x3e) {
        pos += 2;
        break;
      }
      if (this.bytes[pos] !== 0x2f) {
        // Recover from unexpected token inside dictionary
        const w = this.readWord(pos);
        if (w.nextPos <= pos) break;
        pos = w.nextPos;
        continue;
      }
      const keyRes = this.parseName(pos);
      const valRes = this.parseObject(keyRes.nextPos);
      dict[keyRes.value] = valRes.value;
      if (valRes.nextPos <= pos) break;
      pos = valRes.nextPos;
    }
    return { value: { __type: 'dict', map: dict }, nextPos: pos };
  }

  parseIndirectObjectAt(offset) {
    let pos = this.skipWsAndComments(offset);
    const numRes = this.readWord(pos);
    const genRes = this.readWord(numRes.nextPos);
    const objKw = this.readWord(genRes.nextPos);
    if (objKw.word !== 'obj') {
      return null;
    }

    const valRes = this.parseObject(objKw.nextPos);
    let nextPos = this.skipWsAndComments(valRes.nextPos);
    const maybeStream = this.readWord(nextPos);

    if (
      maybeStream.word === 'stream' &&
      valRes.value &&
      valRes.value.__type === 'dict'
    ) {
      let streamStart = maybeStream.nextPos;
      if (this.bytes[streamStart] === 0x0d && this.bytes[streamStart + 1] === 0x0a) {
        streamStart += 2;
      } else if (this.bytes[streamStart] === 0x0a || this.bytes[streamStart] === 0x0d) {
        streamStart += 1;
      }

      let lengthVal = valRes.value.map.Length;
      if (lengthVal && lengthVal.__type === 'ref') {
        lengthVal = this.resolve(lengthVal);
      }

      let streamEnd = -1;
      if (typeof lengthVal === 'number' && lengthVal >= 0 && streamStart + lengthVal <= this.len) {
        streamEnd = streamStart + lengthVal;
      } else {
        streamEnd = this.findSequence(streamStart, 'endstream');
        if (streamEnd === -1) streamEnd = this.len;
      }

      return {
        __type: 'stream',
        dict: valRes.value.map,
        rawBytes: this.bytes.subarray(streamStart, streamEnd),
      };
    }

    return valRes.value;
  }

  findSequence(startPos, str) {
    const target = [];
    for (let i = 0; i < str.length; i++) target.push(str.charCodeAt(i));
    outer: for (let i = startPos; i <= this.len - target.length; i++) {
      for (let j = 0; j < target.length; j++) {
        if (this.bytes[i + j] !== target[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  findLastSequence(str, maxSearchBytes = 8192) {
    const start = Math.max(0, this.len - maxSearchBytes);
    const target = [];
    for (let i = 0; i < str.length; i++) target.push(str.charCodeAt(i));
    outer: for (let i = this.len - target.length; i >= start; i--) {
      for (let j = 0; j < target.length; j++) {
        if (this.bytes[i + j] !== target[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  loadXRef() {
    const startXRefPos = this.findLastSequence('startxref');
    if (startXRefPos !== -1) {
      const kw = this.readWord(startXRefPos);
      const offRes = this.readWord(kw.nextPos);
      const firstOffset = parseInt(offRes.word, 10);
      if (!Number.isNaN(firstOffset) && firstOffset >= 0 && firstOffset < this.len) {
        this.parseXRefChain(firstOffset);
      }
    }

    // Fallback scan if xref table was incomplete or absent
    if (this.xref.size === 0 || !this.trailer) {
      this.scanObjectsFallback();
    }

    if (this.trailer && this.trailer.Encrypt) {
      this.encrypted = true;
    }
  }

  parseXRefChain(offset) {
    const visited = new Set();
    let currentOffset = offset;

    while (
      typeof currentOffset === 'number' &&
      currentOffset >= 0 &&
      currentOffset < this.len &&
      !visited.has(currentOffset)
    ) {
      visited.add(currentOffset);
      const pos = this.skipWsAndComments(currentOffset);
      const firstWord = this.readWord(pos);

      if (firstWord.word === 'xref') {
        const trailerMap = this.parseClassicXRef(firstWord.nextPos);
        if (trailerMap) {
          if (!this.trailer) this.trailer = trailerMap;
          if (trailerMap.XRefStm && typeof trailerMap.XRefStm === 'number') {
            this.parseXRefStream(trailerMap.XRefStm);
          }
          currentOffset = typeof trailerMap.Prev === 'number' ? trailerMap.Prev : null;
        } else {
          currentOffset = null;
        }
      } else {
        const trailerMap = this.parseXRefStream(currentOffset);
        if (trailerMap) {
          if (!this.trailer) this.trailer = trailerMap;
          currentOffset = typeof trailerMap.Prev === 'number' ? trailerMap.Prev : null;
        } else {
          currentOffset = null;
        }
      }
    }
  }

  parseClassicXRef(pos) {
    while (pos < this.len) {
      pos = this.skipWsAndComments(pos);
      const w = this.readWord(pos);
      if (w.word === 'trailer') {
        const dictRes = this.parseObject(w.nextPos);
        return dictRes.value && dictRes.value.__type === 'dict' ? dictRes.value.map : null;
      }
      const startObj = parseInt(w.word, 10);
      const countRes = this.readWord(w.nextPos);
      const count = parseInt(countRes.word, 10);
      if (Number.isNaN(startObj) || Number.isNaN(count)) break;

      pos = this.skipWsAndComments(countRes.nextPos);
      for (let i = 0; i < count && pos + 18 <= this.len; i++) {
        // Read 20-byte (or line-terminated) xref entry
        let lineEnd = pos;
        while (lineEnd < this.len && this.bytes[lineEnd] !== 0x0a && this.bytes[lineEnd] !== 0x0d) {
          lineEnd++;
        }
        const line = bytesToLatin1(this.bytes, pos, lineEnd).trim();
        const parts = line.split(/\s+/);
        if (parts.length >= 3 && parts[2] === 'n') {
          const objNum = startObj + i;
          if (!this.xref.has(objNum)) {
            this.xref.set(objNum, {
              type: 'uncompressed',
              offset: parseInt(parts[0], 10),
            });
          }
        }
        pos = lineEnd;
        while (pos < this.len && (this.bytes[pos] === 0x0a || this.bytes[pos] === 0x0d)) {
          pos++;
        }
      }
    }
    return null;
  }

  parseXRefStream(offset) {
    const obj = this.parseIndirectObjectAt(offset);
    if (!obj || obj.__type !== 'stream') return null;

    const dict = obj.dict;
    const w = dict.W;
    if (!Array.isArray(w) || w.length < 3) return dict;

    const decoded = this.decodeStream(obj);
    const w0 = w[0] || 0;
    const w1 = w[1] || 0;
    const w2 = w[2] || 0;
    const entrySize = w0 + w1 + w2;
    if (entrySize <= 0) return dict;

    const indexArr = Array.isArray(dict.Index) ? dict.Index : [0, dict.Size || 0];

    const readInt = (buf, off, size) => {
      let val = 0;
      for (let i = 0; i < size; i++) {
        val = val * 256 + buf[off + i];
      }
      return val;
    };

    let dataPos = 0;
    for (let k = 0; k + 1 < indexArr.length; k += 2) {
      const startObj = indexArr[k];
      const count = indexArr[k + 1];
      for (let i = 0; i < count && dataPos + entrySize <= decoded.length; i++) {
        const type = w0 === 0 ? 1 : readInt(decoded, dataPos, w0);
        const f2 = readInt(decoded, dataPos + w0, w1);
        const f3 = readInt(decoded, dataPos + w0 + w1, w2);
        dataPos += entrySize;

        const objNum = startObj + i;
        if (!this.xref.has(objNum)) {
          if (type === 1) {
            this.xref.set(objNum, { type: 'uncompressed', offset: f2 });
          } else if (type === 2) {
            this.xref.set(objNum, { type: 'compressed', stmNum: f2, index: f3 });
          }
        }
      }
    }

    return dict;
  }

  scanObjectsFallback() {
    const text = bytesToLatin1(this.bytes);
    const objRegex = /(?:^|[\r\n])\s*(\d+)\s+\d+\s+obj\b/g;
    let m;
    while ((m = objRegex.exec(text)) !== null) {
      const num = parseInt(m[1], 10);
      const startOffset = m.index + m[0].indexOf(m[1]);
      if (!this.xref.has(num)) {
        this.xref.set(num, { type: 'uncompressed', offset: startOffset });
      }
    }

    if (!this.trailer) {
      const trailerIdx = this.findLastSequence('trailer', 65536);
      if (trailerIdx !== -1) {
        const w = this.readWord(trailerIdx);
        const dictRes = this.parseObject(w.nextPos);
        if (dictRes.value && dictRes.value.__type === 'dict') {
          this.trailer = dictRes.value.map;
        }
      }
    }
  }

  decodeStream(streamObj) {
    if (!streamObj || streamObj.__type !== 'stream') return new Uint8Array(0);
    let data = streamObj.rawBytes;
    const dict = streamObj.dict;

    let filters = dict.Filter;
    if (!filters) return data;
    if (!Array.isArray(filters)) filters = [filters];

    let decodeParms = dict.DecodeParms;
    if (!Array.isArray(decodeParms)) decodeParms = [decodeParms];

    for (let i = 0; i < filters.length; i++) {
      const filterName = filters[i];
      const parms = this.resolve(decodeParms[i]);
      const parmMap = parms && parms.__type === 'dict' ? parms.map : null;

      if (filterName === 'FlateDecode' || filterName === 'Fl') {
        data = inflateZlib(data);
        if (parmMap && typeof parmMap.Predictor === 'number' && parmMap.Predictor >= 10) {
          data = applyPngPredictor(
            data,
            parmMap.Predictor,
            parmMap.Columns || 1,
            parmMap.Colors || 1,
            parmMap.BitsPerComponent || 8
          );
        }
      } else if (filterName === 'ASCIIHexDecode' || filterName === 'AHx') {
        data = decodeAsciiHex(data);
      } else if (filterName === 'ASCII85Decode' || filterName === 'A85') {
        data = decodeAscii85(data);
      }
    }

    return data;
  }

  getObject(objNum) {
    if (this.objCache.has(objNum)) return this.objCache.get(objNum);

    const entry = this.xref.get(objNum);
    if (!entry) return null;

    if (entry.type === 'uncompressed') {
      const val = this.parseIndirectObjectAt(entry.offset);
      this.objCache.set(objNum, val);
      return val;
    }

    if (entry.type === 'compressed') {
      let stmMap = this.objStmCache.get(entry.stmNum);
      if (!stmMap) {
        stmMap = this.loadObjectStream(entry.stmNum);
        this.objStmCache.set(entry.stmNum, stmMap);
      }
      const val = stmMap.get(objNum) ?? null;
      this.objCache.set(objNum, val);
      return val;
    }

    return null;
  }

  loadObjectStream(stmNum) {
    const map = new Map();
    const stmObj = this.getObject(stmNum);
    if (!stmObj || stmObj.__type !== 'stream') return map;

    const first = stmObj.dict.First || 0;
    const n = stmObj.dict.N || 0;
    const data = this.decodeStream(stmObj);
    const subReader = new PdfReader(data);

    const header = [];
    let pos = 0;
    for (let i = 0; i < n; i++) {
      const numWord = subReader.readWord(pos);
      const offWord = subReader.readWord(numWord.nextPos);
      pos = offWord.nextPos;
      const objNum = parseInt(numWord.word, 10);
      const relOff = parseInt(offWord.word, 10);
      if (!Number.isNaN(objNum) && !Number.isNaN(relOff)) {
        header.push({ objNum, offset: first + relOff });
      }
    }

    for (const item of header) {
      const parsed = subReader.parseObject(item.offset);
      map.set(item.objNum, parsed.value);
    }
    return map;
  }

  resolve(val) {
    let current = val;
    let guard = 0;
    while (current && current.__type === 'ref' && guard++ < 16) {
      current = this.getObject(current.num);
    }
    return current;
  }

  getDictMap(val) {
    const resolved = this.resolve(val);
    if (!resolved) return null;
    if (resolved.__type === 'dict') return resolved.map;
    if (resolved.__type === 'stream') return resolved.dict;
    return null;
  }
}

function buildFontDecoder(reader, fontRefOrDict) {
  const fontMap = reader.getDictMap(fontRefOrDict);
  if (!fontMap) {
    return (bytes) => decodeDefaultBytes(bytes, 'WinAnsiEncoding', null);
  }

  // 1. Check /ToUnicode CMap
  let toUnicode = null;
  if (fontMap.ToUnicode) {
    const cmapObj = reader.resolve(fontMap.ToUnicode);
    if (cmapObj && cmapObj.__type === 'stream') {
      try {
        const cmapBytes = reader.decodeStream(cmapObj);
        toUnicode = parseToUnicodeCMap(cmapBytes);
      } catch {
        toUnicode = null;
      }
    }
  }

  // 2. Check /Encoding
  let baseEncoding = 'WinAnsiEncoding';
  let differences = null;
  const encVal = reader.resolve(fontMap.Encoding);
  if (typeof encVal === 'string') {
    baseEncoding = encVal;
  } else if (encVal && encVal.__type === 'dict') {
    if (typeof encVal.map.BaseEncoding === 'string') {
      baseEncoding = encVal.map.BaseEncoding;
    }
    if (Array.isArray(encVal.map.Differences)) {
      differences = new Map();
      let code = 0;
      for (const item of encVal.map.Differences) {
        if (typeof item === 'number') {
          code = item;
        } else if (typeof item === 'string') {
          const ch = GLYPH_TO_UNICODE[item];
          if (ch) differences.set(code, ch);
          code++;
        }
      }
    }
  }

  return (bytes) => {
    if (!bytes || bytes.length === 0) return '';

    if (toUnicode && toUnicode.map.size > 0) {
      const step = toUnicode.codeByteLen;
      let out = '';
      if (step === 2 && bytes.length >= 2) {
        for (let i = 0; i + 1 < bytes.length; i += 2) {
          const code = (bytes[i] << 8) | bytes[i + 1];
          const mapped = toUnicode.map.get(code);
          if (mapped !== undefined) {
            out += mapped;
          } else if (code >= 0x20 && code <= 0x7e) {
            out += String.fromCharCode(code);
          }
        }
        return out;
      }
      for (let i = 0; i < bytes.length; i++) {
        const code = bytes[i];
        const mapped = toUnicode.map.get(code);
        if (mapped !== undefined) {
          out += mapped;
        } else {
          out += decodeSingleByte(code, baseEncoding, differences);
        }
      }
      return out;
    }

    // UTF-16BE BOM check
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return decodeUtf16Be(bytes.subarray(2));
    }

    return decodeDefaultBytes(bytes, baseEncoding, differences);
  };
}

function decodeSingleByte(b, baseEncoding, differences) {
  if (differences && differences.has(b)) {
    return differences.get(b);
  }
  if (b < 0x80) {
    return b >= 0x20 || b === 0x09 || b === 0x0a || b === 0x0d ? String.fromCharCode(b) : '';
  }
  if (baseEncoding === 'MacRomanEncoding') {
    return String.fromCharCode(MAC_ROMAN_HIGH[b - 0x80]);
  }
  return String.fromCharCode(WIN_ANSI_HIGH[b] || b);
}

function decodeDefaultBytes(bytes, baseEncoding, differences) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += decodeSingleByte(bytes[i], baseEncoding, differences);
  }
  return out;
}

function extractTextFromContentStream(streamBytes, resourcesMap, reader, depth = 0) {
  if (!streamBytes || streamBytes.length === 0 || depth > 5) return '';

  const fontDecoders = new Map();
  const fontsMap = resourcesMap ? reader.getDictMap(resourcesMap.Font) : null;
  if (fontsMap) {
    for (const [fontKey, fontRef] of Object.entries(fontsMap)) {
      fontDecoders.set(fontKey, buildFontDecoder(reader, fontRef));
    }
  }
  const xObjectsMap = resourcesMap ? reader.getDictMap(resourcesMap.XObject) : null;

  const subReader = new PdfReader(streamBytes);
  const stack = [];
  let inText = false;
  let currentFont = null;
  let lastY = null;
  let output = '';

  const appendText = (str) => {
    if (!str) return;
    output += str;
  };

  const appendSpaceIfNeeded = () => {
    if (output.length > 0 && !/\s$/.test(output)) {
      output += ' ';
    }
  };

  const appendNewlineIfNeeded = () => {
    if (output.length > 0 && !output.endsWith('\n')) {
      output += '\n';
    }
  };

  const decodeWithCurrentFont = (bytes) => {
    const decoder = currentFont ? fontDecoders.get(currentFont) : null;
    if (decoder) return decoder(bytes);
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return decodeUtf16Be(bytes.subarray(2));
    }
    return decodeDefaultBytes(bytes, 'WinAnsiEncoding', null);
  };

  let pos = 0;
  while (pos < subReader.len) {
    pos = subReader.skipWsAndComments(pos);
    if (pos >= subReader.len) break;

    const tokenRes = subReader.parseObject(pos);
    if (tokenRes.nextPos <= pos) break;
    pos = tokenRes.nextPos;

    const token = tokenRes.value;
    if (token && token.__type === 'op') {
      const op = token.name;

      if (op === 'BI') {
        // Skip inline image data: BI ... ID <binary> EI
        const idPos = subReader.findSequence(pos, 'ID');
        if (idPos !== -1) {
          let scan = idPos + 2;
          if (scan < subReader.len && PDF_WHITESPACE.has(subReader.bytes[scan])) {
            scan++;
          }
          while (scan + 2 < subReader.len) {
            if (
              PDF_WHITESPACE.has(subReader.bytes[scan]) &&
              subReader.bytes[scan + 1] === 0x45 && // 'E'
              subReader.bytes[scan + 2] === 0x49 && // 'I'
              (scan + 3 >= subReader.len || PDF_WHITESPACE.has(subReader.bytes[scan + 3]))
            ) {
              pos = scan + 3;
              break;
            }
            scan++;
          }
          if (scan + 2 >= subReader.len) pos = subReader.len;
        }
      } else if (op === 'BT') {
        inText = true;
        lastY = null;
      } else if (op === 'ET') {
        inText = false;
        appendNewlineIfNeeded();
      } else if (op === 'Tf' && stack.length >= 2) {
        const fontName = stack[stack.length - 2];
        if (typeof fontName === 'string') currentFont = fontName;
      } else if ((op === 'Td' || op === 'TD') && inText && stack.length >= 2) {
        const tx = stack[stack.length - 2];
        const ty = stack[stack.length - 1];
        if (typeof ty === 'number' && Math.abs(ty) > 0.5) {
          appendNewlineIfNeeded();
        } else if (typeof tx === 'number' && tx > 1) {
          appendSpaceIfNeeded();
        }
      } else if (op === 'T*' && inText) {
        appendNewlineIfNeeded();
      } else if (op === 'Tm' && inText && stack.length >= 6) {
        const f = stack[stack.length - 1];
        if (typeof f === 'number') {
          if (lastY !== null && Math.abs(f - lastY) > 1.5) {
            appendNewlineIfNeeded();
          } else if (lastY !== null) {
            appendSpaceIfNeeded();
          }
          lastY = f;
        }
      } else if ((op === 'Tj' || op === "'" || op === '"') && inText && stack.length >= 1) {
        if (op === "'" || op === '"') appendNewlineIfNeeded();
        const strObj = stack[stack.length - 1];
        if (strObj && strObj.__type === 'str') {
          appendText(decodeWithCurrentFont(strObj.bytes));
        }
      } else if (op === 'TJ' && inText && stack.length >= 1) {
        const arr = stack[stack.length - 1];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && item.__type === 'str') {
              appendText(decodeWithCurrentFont(item.bytes));
            } else if (typeof item === 'number' && item < -120) {
              appendSpaceIfNeeded();
            }
          }
        }
      } else if (op === 'Do' && stack.length >= 1 && xObjectsMap) {
        const xObjName = stack[stack.length - 1];
        if (typeof xObjName === 'string' && xObjectsMap[xObjName]) {
          const xObj = reader.resolve(xObjectsMap[xObjName]);
          if (xObj && xObj.__type === 'stream' && xObj.dict.Subtype === 'Form') {
            try {
              const formBytes = reader.decodeStream(xObj);
              const formRes = reader.getDictMap(xObj.dict.Resources) || resourcesMap;
              const formText = extractTextFromContentStream(formBytes, formRes, reader, depth + 1);
              if (formText) {
                appendNewlineIfNeeded();
                appendText(formText);
                appendNewlineIfNeeded();
              }
            } catch {
              // Skip unreadable form XObject
            }
          }
        }
      }

      stack.length = 0;
    } else {
      stack.push(token);
      if (stack.length > 64) stack.shift();
    }
  }

  return output;
}

function collectPages(reader, nodeRefOrDict, inheritedResources, pages, visited) {
  if (!nodeRefOrDict) return;
  if (nodeRefOrDict.__type === 'ref') {
    if (visited.has(nodeRefOrDict.num)) return;
    visited.add(nodeRefOrDict.num);
  }

  const nodeMap = reader.getDictMap(nodeRefOrDict);
  if (!nodeMap) return;

  const nodeResources = reader.getDictMap(nodeMap.Resources) || inheritedResources;
  const nodeType = nodeMap.Type;

  if (nodeType === 'Pages' || Array.isArray(nodeMap.Kids)) {
    const kids = reader.resolve(nodeMap.Kids);
    if (Array.isArray(kids)) {
      for (const kid of kids) {
        collectPages(reader, kid, nodeResources, pages, visited);
      }
    }
    return;
  }

  pages.push({ pageMap: nodeMap, resourcesMap: nodeResources });
}

function cleanExtractedText(raw) {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Extract readable text from raw PDF bytes completely offline.
 * @param {Uint8Array} pdfBytes
 * @returns {{ text: string, pageCount: number, extractedPageCount: number, encrypted: boolean, warning: string | null }}
 */
export function extractTextFromPdfBytes(pdfBytes) {
  if (!(pdfBytes instanceof Uint8Array) || pdfBytes.length < 8) {
    return {
      text: '',
      pageCount: 0,
      extractedPageCount: 0,
      encrypted: false,
      warning: 'The selected file is empty or unreadable.',
    };
  }

  const headerSlice = bytesToLatin1(pdfBytes, 0, Math.min(1024, pdfBytes.length));
  if (!headerSlice.includes('%PDF-')) {
    return {
      text: '',
      pageCount: 0,
      extractedPageCount: 0,
      encrypted: false,
      warning: 'The selected file does not appear to be a valid PDF document.',
    };
  }

  const reader = new PdfReader(pdfBytes);
  reader.loadXRef();

  if (reader.encrypted) {
    return {
      text: '',
      pageCount: 0,
      extractedPageCount: 0,
      encrypted: true,
      warning: 'This PDF is password-protected or encrypted. Text extraction is unavailable.',
    };
  }

  const pages = [];
  if (reader.trailer && reader.trailer.Root) {
    const catalogMap = reader.getDictMap(reader.trailer.Root);
    if (catalogMap && catalogMap.Pages) {
      collectPages(reader, catalogMap.Pages, null, pages, new Set());
    }
  }

  // Fallback if trailer/Root didn't resolve: scan known objects for /Type /Page
  if (pages.length === 0) {
    for (const [objNum] of reader.xref.entries()) {
      const obj = reader.getObject(objNum);
      if (obj && obj.__type === 'dict' && obj.map.Type === 'Page') {
        pages.push({
          pageMap: obj.map,
          resourcesMap: reader.getDictMap(obj.map.Resources),
        });
      }
    }
  }

  if (pages.length === 0) {
    return {
      text: '',
      pageCount: 0,
      extractedPageCount: 0,
      encrypted: false,
      warning: 'Could not locate readable pages in this PDF.',
    };
  }

  const pageTexts = [];
  for (const { pageMap, resourcesMap } of pages) {
    let contentsVal = reader.resolve(pageMap.Contents);
    if (!contentsVal) continue;
    if (!Array.isArray(contentsVal)) contentsVal = [contentsVal];

    const streamChunks = [];
    for (const item of contentsVal) {
      const stm = reader.resolve(item);
      if (stm && stm.__type === 'stream') {
        try {
          const decoded = reader.decodeStream(stm);
          if (decoded.length > 0) streamChunks.push(decoded);
        } catch {
          // Ignore unreadable individual content stream
        }
      }
    }

    if (streamChunks.length === 0) continue;

    // Concatenate multiple content streams separated by a space
    const totalLen = streamChunks.reduce((sum, c) => sum + c.length + 1, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of streamChunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
      combined[offset++] = 0x20;
    }

    const pageText = cleanExtractedText(
      extractTextFromContentStream(combined, resourcesMap, reader, 0)
    );
    if (pageText) {
      pageTexts.push(pageText);
    }
  }

  const finalText = pageTexts.join('\n\n').trim();
  return {
    text: finalText,
    pageCount: pages.length,
    extractedPageCount: pageTexts.length,
    encrypted: false,
    warning: finalText
      ? null
      : 'No selectable text was found in this PDF. It may contain scanned images or outlined vector text.',
  };
}
