/**
 * JavaScript sources of the polyfills every engine injects into a fresh
 * context. QuickJS evaluates them through `polyfills.ts`; the V8 engine
 * evaluates the same strings, so both engines expose the same `self`,
 * `TextEncoder` / `TextDecoder` and `atob` / `btoa`.
 *
 * Don't reformat the sources: QuickJS stack frames (`at atob (eval.js:30:17)`)
 * point at their line numbers.
 */

/** UMD/IIFE libraries check `self` to detect a browser-like environment. */
export const SELF_POLYFILL_SOURCE = `globalThis.self = globalThis;`;

/** UTF-8 only: string to bytes. */
export const TEXT_ENCODER_POLYFILL_SOURCE = `
(function() {
  globalThis.TextEncoder = class TextEncoder {
    constructor() {
      this.encoding = 'utf-8';
    }
    encode(str) {
      if (typeof str !== 'string') str = String(str);
      const utf8 = [];
      for (let i = 0; i < str.length; i++) {
        let charCode = str.charCodeAt(i);
        if (charCode < 0x80) {
          utf8.push(charCode);
        } else if (charCode < 0x800) {
          utf8.push(0xc0 | (charCode >> 6), 0x80 | (charCode & 0x3f));
        } else if (charCode >= 0xd800 && charCode <= 0xdbff) {
          // Surrogate pair
          i++;
          const low = str.charCodeAt(i);
          const codePoint = 0x10000 + ((charCode - 0xd800) << 10) + (low - 0xdc00);
          utf8.push(
            0xf0 | (codePoint >> 18),
            0x80 | ((codePoint >> 12) & 0x3f),
            0x80 | ((codePoint >> 6) & 0x3f),
            0x80 | (codePoint & 0x3f)
          );
        } else {
          utf8.push(
            0xe0 | (charCode >> 12),
            0x80 | ((charCode >> 6) & 0x3f),
            0x80 | (charCode & 0x3f)
          );
        }
      }
      return new Uint8Array(utf8);
    }
  };
})();
`;

/** UTF-8 only: bytes to string; any other encoding throws a RangeError. */
export const TEXT_DECODER_POLYFILL_SOURCE = `
(function() {
  globalThis.TextDecoder = class TextDecoder {
    constructor(encoding = 'utf-8') {
      this.encoding = encoding.toLowerCase();
      if (this.encoding !== 'utf-8' && this.encoding !== 'utf8') {
        throw new RangeError('Only UTF-8 encoding is supported');
      }
    }
    decode(input) {
      if (!input) return '';
      const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
      let result = '';
      let i = 0;
      while (i < bytes.length) {
        const byte = bytes[i];
        if (byte < 0x80) {
          result += String.fromCharCode(byte);
          i++;
        } else if ((byte & 0xe0) === 0xc0) {
          result += String.fromCharCode(((byte & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
          i += 2;
        } else if ((byte & 0xf0) === 0xe0) {
          result += String.fromCharCode(
            ((byte & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)
          );
          i += 3;
        } else if ((byte & 0xf8) === 0xf0) {
          const codePoint =
            ((byte & 0x07) << 18) |
            ((bytes[i + 1] & 0x3f) << 12) |
            ((bytes[i + 2] & 0x3f) << 6) |
            (bytes[i + 3] & 0x3f);
          // Convert to surrogate pair
          const adjusted = codePoint - 0x10000;
          result += String.fromCharCode(0xd800 + (adjusted >> 10), 0xdc00 + (adjusted & 0x3ff));
          i += 4;
        } else {
          // Invalid UTF-8, skip byte
          i++;
        }
      }
      return result;
    }
  };
})();
`;

/** atob / btoa; invalid input throws `DOMException` named `InvalidCharacterError`. */
export const BASE64_POLYFILL_SOURCE = `
(function() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';

  globalThis.btoa = function btoa(str) {
    if (typeof str !== 'string') str = String(str);
    let output = '';
    for (let i = 0; i < str.length; i += 3) {
      const a = str.charCodeAt(i);
      const b = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      const c = i + 2 < str.length ? str.charCodeAt(i + 2) : 0;
      
      if (a > 255 || b > 255 || c > 255) {
        throw new DOMException('Invalid character', 'InvalidCharacterError');
      }
      
      const bitmap = (a << 16) | (b << 8) | c;
      output += chars.charAt((bitmap >> 18) & 63);
      output += chars.charAt((bitmap >> 12) & 63);
      output += i + 1 < str.length ? chars.charAt((bitmap >> 6) & 63) : '=';
      output += i + 2 < str.length ? chars.charAt(bitmap & 63) : '=';
    }
    return output;
  };

  globalThis.atob = function atob(str) {
    if (typeof str !== 'string') str = String(str);
    str = str.replace(/=+$/, '');
    if (str.length % 4 === 1) {
      throw new DOMException('Invalid base64 string', 'InvalidCharacterError');
    }
    let output = '';
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < str.length; i++) {
      const idx = chars.indexOf(str[i]);
      if (idx === -1) {
        throw new DOMException('Invalid character', 'InvalidCharacterError');
      }
      buffer = (buffer << 6) | idx;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        output += String.fromCharCode((buffer >> bits) & 0xff);
      }
    }
    return output;
  };
})();
`;

/**
 * `DOMException` for engines without it. QuickJS-ng ships one natively; a bare
 * V8 isolate does not, and the base64 polyfill throws it. Matches QuickJS-ng
 * where code can observe it: `name`, `message`, legacy `code` and the
 * `*_ERR` constants, `instanceof Error`, `String(e)` as `Name: message`,
 * `[object DOMException]`, `JSON.stringify(e)` as `{}`, and a non-enumerable
 * global.
 */
export const DOMEXCEPTION_POLYFILL_SOURCE = `
(function() {
  // Legacy code - 1; null marks codes no current name maps to
  const names = [
    'IndexSizeError', null, 'HierarchyRequestError', 'WrongDocumentError',
    'InvalidCharacterError', null, 'NoModificationAllowedError', 'NotFoundError',
    'NotSupportedError', 'InUseAttributeError', 'InvalidStateError', 'SyntaxError',
    'InvalidModificationError', 'NamespaceError', 'InvalidAccessError', null,
    'TypeMismatchError', 'SecurityError', 'NetworkError', 'AbortError', 'URLMismatchError',
    'QuotaExceededError', 'TimeoutError', 'InvalidNodeTypeError', 'DataCloneError'
  ];
  const constants = [
    'INDEX_SIZE_ERR', 'DOMSTRING_SIZE_ERR', 'HIERARCHY_REQUEST_ERR', 'WRONG_DOCUMENT_ERR',
    'INVALID_CHARACTER_ERR', 'NO_DATA_ALLOWED_ERR', 'NO_MODIFICATION_ALLOWED_ERR', 'NOT_FOUND_ERR',
    'NOT_SUPPORTED_ERR', 'INUSE_ATTRIBUTE_ERR', 'INVALID_STATE_ERR', 'SYNTAX_ERR',
    'INVALID_MODIFICATION_ERR', 'NAMESPACE_ERR', 'INVALID_ACCESS_ERR', 'VALIDATION_ERR',
    'TYPE_MISMATCH_ERR', 'SECURITY_ERR', 'NETWORK_ERR', 'ABORT_ERR', 'URL_MISMATCH_ERR',
    'QUOTA_EXCEEDED_ERR', 'TIMEOUT_ERR', 'INVALID_NODE_TYPE_ERR', 'DATA_CLONE_ERR'
  ];

  class DOMException extends Error {
    constructor(message, name) {
      super(message);
      Object.defineProperty(this, 'name', {
        value: name === undefined ? 'Error' : String(name),
        writable: true,
        configurable: true,
      });
    }
    get code() {
      return names.indexOf(this.name) + 1;
    }
  }

  Object.defineProperty(DOMException.prototype, Symbol.toStringTag, {
    value: 'DOMException',
    configurable: true,
  });

  constants.forEach((constant, i) => {
    const descriptor = { value: i + 1, enumerable: true };
    Object.defineProperty(DOMException, constant, descriptor);
    Object.defineProperty(DOMException.prototype, constant, descriptor);
  });

  Object.defineProperty(globalThis, 'DOMException', {
    value: DOMException,
    writable: true,
    configurable: true,
  });
})();
`;

/** The polyfills QuickJS injects, in order. The V8 engine runs DOMException first, then these. */
export const SHARED_POLYFILL_SOURCES: ReadonlyArray<{ name: string; code: string }> = [
  { name: 'self', code: SELF_POLYFILL_SOURCE },
  { name: 'TextEncoder', code: TEXT_ENCODER_POLYFILL_SOURCE },
  { name: 'TextDecoder', code: TEXT_DECODER_POLYFILL_SOURCE },
  { name: 'Base64', code: BASE64_POLYFILL_SOURCE },
];
