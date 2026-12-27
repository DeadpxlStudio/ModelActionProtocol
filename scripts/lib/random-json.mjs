// =============================================================================
// Random JSON values for the cross-language differential tests, from a seed,
// so that a run can be replayed.
//
// The values lean on what has broken cross-language hashing before:
//
//   - numbers below 1e-4, and from 2^53 up to 1e21, where Python's repr() and
//     ECMAScript lay the same digits out differently
//   - object keys whose UTF-16 order differs from their code point order
//   - member names that mean something to a JavaScript object ("__proto__")
// =============================================================================

/** mulberry32: a small seeded generator, so a run can be replayed. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const STRINGS = [
  "", "plain", 'with "quotes" and \\ backslash', "line\nbreak\ttab\r\b\f", "\u0000\u0001\u001f",
  "\u007f\u0080\u00ff", "caf\u00e9", "cafe\u0301", "\u4f60\u597d", "\ud83e\udd50", "\ud835\udcb3",
  "\u2028\u2029", "\ue000", "\uffff", "\ufb01", "\u20ac", "<script>&amp;</script>", "1e3", " padded ",
];

export const KEYS = [
  "a", "b", "A", "_", "id", "amount", "1", "2", "10", "01", "1.5", "-1", "", " ", "\u00e9", "e\u0301",
  "\u20ac", "\r", "\n", '"', "\\", "\u0080", "\ud83d\ude02", "\ue000", "\ufb33", "\uffff", "__proto__",
  "constructor", "toString", "length",
];

/**
 * A generator of random values. `numbers` counts how many numbers of each
 * class it has handed out.
 */
export function makeValues(seed) {
  const rand = mulberry32(seed);
  const int = (n) => Math.floor(rand() * n);
  const pick = (items) => items[int(items.length)];
  const numbers = {};

  const view = new DataView(new ArrayBuffer(8));
  /** 1 to 17 random significant digits, at the given power of ten. */
  const decimal = (exponent) => {
    let digits = String(1 + int(9));
    for (let i = int(17); i > 0; i--) digits += int(10);
    return Number(`${digits[0]}.${digits.slice(1) || "0"}e${exponent}`);
  };

  // Each class is a range where a number serializer can go wrong.
  const classes = {
    safeInteger: () =>
      pick([
        0, 1, -1, 255, 2 ** 31, -(2 ** 31), 9007199254740991, -9007199254740991,
        int(2 ** 31), -int(2 ** 31), int(2 ** 21) * 2 ** 32 + int(2 ** 32),
      ]),
    below1e4: () => decimal(-(5 + int(16))) * (int(8) ? 1 : -1), // [1e-20, 1e-4)
    from2to53: () => 2 ** 53 + 2 * int(2 ** 30), // integers no longer "safe"
    from1e16to1e21: () => decimal(16 + int(5)), // ECMAScript writes plain digits
    from1e21: () => decimal(21 + int(280)), // exponent form
    anyDouble: () => {
      for (;;) {
        view.setUint32(0, int(2 ** 32));
        view.setUint32(4, int(2 ** 32));
        const value = view.getFloat64(0);
        if (Number.isFinite(value)) return value;
      }
    },
    shortDecimal: () => Number((rand() * 10 ** int(7)).toFixed(int(6))) * (int(4) ? 1 : -1),
    edge: () =>
      pick([
        1e21, 1e-6, 1e-7, 9007199254740992, 9007199254740994, 1e20, 123456789012345680000, 5e-324,
        1.7976931348623157e308, 2.2250738585072014e-308, -0, 4.35, 0.1 + 0.2, 100.5, 1e-4, 9.999e-5,
      ]),
  };
  const classNames = Object.keys(classes);

  function number() {
    const name = pick(classNames);
    numbers[name] = (numbers[name] ?? 0) + 1;
    return classes[name]();
  }

  function codePoint() {
    switch (int(6)) {
      case 0: return int(0x20); // control
      case 1: return 0x20 + int(0x5f); // printable ASCII
      case 2: return 0x80 + int(0x780); // two UTF-8 bytes
      case 3: return 0x800 + int(0xd000); // BMP below the surrogates
      case 4: return 0xe000 + int(0x2000); // BMP above the surrogates
      default: return 0x10000 + int(0x100000); // astral: a surrogate pair in UTF-16
    }
  }

  const randomString = () => String.fromCodePoint(...Array.from({ length: int(10) }, codePoint));
  const string = () => (int(3) ? pick(STRINGS) : randomString());
  const key = () => (int(4) ? pick(KEYS) : randomString());

  /** Own property, even for "__proto__". */
  const set = (object, name, value) =>
    Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true });

  function value(depth) {
    switch (int(depth <= 0 ? 6 : 10)) {
      case 0: return null;
      case 1: return int(2) === 0;
      case 2: case 3: return number();
      case 4: case 5: return string();
      case 6: case 7: return object(depth - 1);
      default: return Array.from({ length: int(5) }, () => value(depth - 1));
    }
  }

  function object(depth) {
    const result = {};
    for (let i = int(6); i > 0; i--) set(result, key(), value(depth));
    // UTF-16 order here is astral, U+E000, U+FB33; code point order is not.
    if (int(10) === 0) for (const name of ["\ufb33", "\ud83d\ude02", "\ue000"]) set(result, name, number());
    return result;
  }

  return { rand, int, pick, number, string, key, set, value, object, classes, numbers };
}
