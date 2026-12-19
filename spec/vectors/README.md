# Shared test vectors

## Canonicalization

`v0.1/canonicalization.json` pins the canonical JSON (RFC 8785) and the hashes of MAP spec v0.1 for values the conformance fixtures do not reach. Both reference implementations read this one file in their test suites:

- TypeScript: `src/__tests__/conformance.test.ts`
- Python: `python/tests/test_conformance.py`

A third implementation that passes every row here, and verifies every ledger in `../fixtures/v0.1/`, agrees with the other two on what a hash is.

### What is in the file

| Key | Rows | What a row pins |
|---|---|---|
| `numbers` | 57 | An IEEE 754 double, as 16 hex digits (`ieee`), and its canonical text (`canonical`). 24 rows are RFC 8785 Appendix B. Of the other 33, 17 sit in the ranges where a number serializer most often goes wrong (below 1e-4, and from 2^53 up to 1e21, with the switch to exponent form at 1e-6 and 1e21), and 16 are controls on either side of them |
| `documents` | 11 | A JSON text (`json`), its canonical form (`canonical`) and the SHA-256 of that form (`stateHash`). Includes RFC 8785's primitives and key-sorting samples, keys whose UTF-16 order differs from their code point order, and every escape form RFC 8785 defines |
| `entries` | 2 | A two-entry chain (spec §6.2) whose action, critic and state hold numbers from the ranges above, with each entry's `hash` |
| `outsideDomain` | 5 | Input RFC 8785 §3.1 excludes: an integer no double can hold, a 64-bit id, a number that overflows, a lone surrogate, duplicate property names. **Informative.** Each row records what each implementation does, and they are allowed to differ |

Every `source` field says where the expected value comes from: the RFC 8785 section or MAP spec section it is copied from, or V8, which RFC 8785 §3.2.2.3 names as a reference for number serialization.

### Adding a row

Add a row when you find a value two implementations could disagree on. Take the expected value from RFC 8785 or from V8 (`JSON.stringify` for a number; the `canonicalize` package for a document), never from the implementation under test. The file is ASCII: write non-ASCII characters as `\u` escapes so no editor can change them.

The directory is versioned with the spec. A change to the canonicalization rule is a new spec version and a new directory, as for the fixtures (spec §9).
