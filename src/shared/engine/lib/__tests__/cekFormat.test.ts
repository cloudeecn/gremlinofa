import { describe, it, expect } from 'vitest';
import {
  isBase32,
  bytesToBase32,
  base32ToBytes,
  bytesToBase64,
  base64ToBytes,
  decodeCEK,
  convertCEKToBase32,
  generateCEKBase32,
} from '../cekFormat';

const encodeAscii = (text: string) => Uint8Array.from(text, c => c.charCodeAt(0));

describe('cekFormat', () => {
  describe('isBase32', () => {
    it.each([
      ['lowercase RFC 4648 alphabet', 'abcdefghijklmnopqrstuvwxyz234567', true],
      ['uppercase input', 'MZXW6YTBOI', true],
      ['whitespace-separated groups', 'abcd efgh\t2345\n67', true],
      ['empty string', '', false],
      ['whitespace only', '   \t\n ', false],
      ['invalid digit 0', 'abc0def', false],
      ['invalid digit 1', 'abc1def', false],
      ['invalid digit 8', 'abc8def', false],
      ['invalid digit 9', 'abc9def', false],
      ['base64 padding =', 'mzxw6===', false],
      ['base64 + symbol', 'abcd+efg', false],
      ['base64 / symbol', 'abcd/efg', false],
    ])('%s (%j) -> %s', (_label, input, expected) => {
      expect(isBase32(input)).toBe(expected);
    });
  });

  describe('bytesToBase32 / base32ToBytes', () => {
    // RFC 4648 section 10 test vectors (lowercase, unpadded) cover every bit-remainder length.
    it.each([
      ['', ''],
      ['f', 'my'],
      ['fo', 'mzxq'],
      ['foo', 'mzxw6'],
      ['foob', 'mzxw6yq'],
      ['fooba', 'mzxw6ytb'],
      ['foobar', 'mzxw6ytboi'],
    ])('encodes and decodes RFC 4648 vector %j <-> %j', (ascii, expectedBase32) => {
      const bytes = encodeAscii(ascii);
      expect(bytesToBase32(bytes)).toBe(expectedBase32);
      expect(base32ToBytes(expectedBase32)).toEqual(bytes);
    });

    it('round-trips 32-byte keys including all-zeros and all-0xff', () => {
      const zeroKey = new Uint8Array(32);
      const maxKey = new Uint8Array(32).fill(0xff);
      const rampKey = Uint8Array.from({ length: 32 }, (_, i) => (i * 17) & 0xff);

      for (const key of [zeroKey, maxKey, rampKey]) {
        const encoded = bytesToBase32(key);
        expect(encoded).toHaveLength(52);
        expect(isBase32(encoded)).toBe(true);
        expect(base32ToBytes(encoded)).toEqual(key);
      }
    });

    it('decodes base32 case-insensitively and ignores whitespace', () => {
      expect(base32ToBytes('  MZXW 6YTB\nOI\t')).toEqual(encodeAscii('foobar'));
    });

    it.each(['0', '1', '8', '9', '=', '+'])('throws on invalid base32 character %j', badChar => {
      expect(() => base32ToBytes(`mzxw${badChar}ytb`)).toThrow(
        `Invalid base32 character: ${badChar}`
      );
    });
  });

  describe('bytesToBase64 / base64ToBytes', () => {
    it('round-trips empty, ASCII, and full 0..255 byte range', () => {
      const empty = new Uint8Array(0);
      const ascii = encodeAscii('hello world');
      const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);

      expect(bytesToBase64(empty)).toBe('');
      expect(base64ToBytes('')).toEqual(empty);

      expect(bytesToBase64(ascii)).toBe('aGVsbG8gd29ybGQ=');
      expect(base64ToBytes('aGVsbG8gd29ybGQ=')).toEqual(ascii);

      expect(base64ToBytes(bytesToBase64(allBytes))).toEqual(allBytes);
    });
  });

  describe('decodeCEK / convertCEKToBase32', () => {
    const keyBytes = Uint8Array.from({ length: 32 }, (_, i) => (i * 31 + 7) & 0xff);
    const keyBase32 = bytesToBase32(keyBytes);
    const keyBase64 = bytesToBase64(keyBytes);

    it('decodes both base32 and base64 CEKs to identical bytes, trimming whitespace', () => {
      expect(isBase32(keyBase32)).toBe(true);
      expect(isBase32(keyBase64)).toBe(false);

      expect(decodeCEK(`  ${keyBase32}\n`)).toEqual(keyBytes);
      expect(decodeCEK(`  ${keyBase64}  `)).toEqual(keyBytes);
    });

    it('converts legacy base64 CEK to base32 preserving underlying bytes', () => {
      const converted = convertCEKToBase32(keyBase64);
      expect(converted).toBe(keyBase32);
      expect(decodeCEK(converted)).toEqual(keyBytes);
    });

    it('returns an already-base32 CEK unchanged', () => {
      expect(convertCEKToBase32(keyBase32)).toBe(keyBase32);
    });
  });

  describe('generateCEKBase32', () => {
    it('generates distinct 52-char lowercase base32 strings encoding 32 random bytes', () => {
      const first = generateCEKBase32();
      const second = generateCEKBase32();

      expect(first).toMatch(/^[a-z2-7]{52}$/);
      expect(second).toMatch(/^[a-z2-7]{52}$/);
      expect(first).not.toBe(second);
      expect(base32ToBytes(first)).toHaveLength(32);
      expect(base32ToBytes(second)).toHaveLength(32);
    });
  });
});
