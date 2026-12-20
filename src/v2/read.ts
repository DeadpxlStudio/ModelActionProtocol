// =============================================================================
// MAP v0.2 — reading a file (spec/SPEC-v0.2-draft.md §12.1)
//
// A signature covers the canonical form of an entry, not the bytes of the
// file the entry travels in. Two verifiers can only agree about a file if
// they first read the same value out of it, and JSON readers differ at the
// edges: bytes that are not UTF-8, text nested very deep, `NaN`. §12.1 says
// what a reader does with each. This is that reader, and every MAP tool
// reads a ledger and a key set through it.
// =============================================================================

/** §12.1 — the deepest arrays and objects may nest in a file a reader accepts. */
export const MAX_TEXT_DEPTH = 128;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * How deep arrays and objects nest in JSON text. Exact for text that is
 * JSON; text that is not is refused by the parser whatever this returns.
 */
function nesting(text: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (inString) {
      if (unit === 0x5c) i++; // a backslash, and the character it escapes
      else if (unit === 0x22) inString = false;
    } else if (unit === 0x22) {
      inString = true;
    } else if (unit === 0x5b || unit === 0x7b) {
      if (++depth > deepest) deepest = depth;
    } else if (unit === 0x5d || unit === 0x7d) {
      depth--;
    }
  }
  return deepest;
}

/**
 * Read a ledger export or a key set, from the bytes of a file or from text,
 * as §12.1 says every reader does. Throws a `SyntaxError` for a file that is
 * not readable: bytes that are not UTF-8, a byte order mark, text that is not
 * JSON (RFC 8259), or text nested deeper than `MAX_TEXT_DEPTH`.
 *
 * What it returns can still hold values with no canonical form (a number
 * too large for a double, half of a surrogate pair). Those are for the
 * verifier to report, record by record (§5).
 */
export function readJson(source: string | Uint8Array): unknown {
  let text: string;
  if (typeof source === "string") {
    text = source;
  } else {
    try {
      text = utf8.decode(source);
    } catch {
      throw new SyntaxError("MAP: the file is not UTF-8");
    }
  }
  if (text.charCodeAt(0) === 0xfeff) {
    throw new SyntaxError("MAP: the file starts with a byte order mark");
  }
  if (nesting(text) > MAX_TEXT_DEPTH) {
    throw new SyntaxError(`MAP: the file nests deeper than ${MAX_TEXT_DEPTH} levels`);
  }
  // ECMAScript's parser is RFC 8259's grammar and nothing more. It reads
  // every number as a double, and of two members with one name keeps the
  // last: both are what §12.1 asks for.
  return JSON.parse(text);
}
