# Shared test vectors

Three files, each read by both reference implementations in their test suites. `v0.1/canonicalization.json` is normative: it pins what a hash is. `v0.1/critic-replies.json` is informative: it pins how the two reference LLM critics read a model's reply. `v0.2/reading.json` belongs to the v0.2 draft: it pins what a reader makes of a file before any check runs.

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

## Critic replies (informative)

`v0.1/critic-replies.json` holds 95 replies a model might give an LLM critic, and what the critic has to make of each. It is not part of the wire format: the spec defines what a verdict looks like in an entry (§4.3), not how an implementation gets one out of a model. It is here because the two reference critics, `createLLMCritic` (TypeScript) and `llm_critic` (Python), should not differ: a reply one accepts and the other flags is a ledger that depends on which language recorded it.

- TypeScript: `src/__tests__/llm-critic.test.ts`
- Python: `python/tests/test_critic_llm.py`

Each row has a `name`, the `reply`, and `expect`:

- `reply` is the reply text: a string, or a list of parts to join, where a part is a string or `{"repeat": "[", "times": 64}`.
- `expect` is `"FLAGGED"` when the critic must not take a verdict from the reply. Otherwise it is the verdict the critic must return: `verdict`, `reason` and, if the reply gave one, `correction`, and nothing else.

The rules the rows hold the critics to:

1. The reply is one JSON object and nothing else, apart from one code fence around it and the whitespace JSON allows (space, tab, line ends).
2. Three members are read: `verdict`, `reason`, `correction`. Anything else in the object is ignored and not kept.
3. `verdict` is exactly `PASS`, `CORRECTED` or `FLAGGED`; `reason` is a string; a correction is `{tool, input}` with a string and an object and no other member. `CORRECTED` needs a correction.
4. What is read has to be something the ledger can hash: no number that overflows a double, no string with a surrogate on its own.
5. Anywhere in the reply, an integer has to be one a double holds exactly, and arrays and objects nest no deeper than 64 levels. These two apply to the whole text because parsers differ there: one rounds a 64-bit id without a word, another cannot read 5,000 digits, and each stops at a nesting depth of its own.
6. A correction has no member named `__proto__`, at any depth. In JavaScript, ordinary assignment to that name sets an object's prototype, so code that copies the value may drop the member or act on it, and the correction applied would not be the one the model wrote. Other names (`constructor`, `toString`) are names like any other.

Anything else is `FLAGGED`. Add a row when you find a reply the two could read differently, with the expected value taken from these rules.

## Reading a file (v0.2 draft)

`v0.2/reading.json` holds 70 files, each given as text or as the hex of its bytes, with what a reader makes of it (`SPEC-v0.2-draft.md` §12.1).

- TypeScript: `src/__tests__/v2-conformance.test.ts`
- Python: `python/tests/test_v2_conformance.py`

A signature covers the canonical form of an entry, not the bytes of the file. Two verifiers agree about a file only if they first read the same value out of it, and the JSON readers of the two languages do not: handed these 70 files, `JSON.parse` over a file decoded the usual way disagrees with the rules on 10 and Python's `json.loads` on 12, and they disagree with each other on most of those. Both implementations read through one small function (`readJson`, `read_json`) that follows the rules, and this file is how a third implementation checks its own.

Each case has a `name`, the file as `text` or `hex`, and:

- `read`: whether a reader reads the file. A file that is not read is unreadable: there is no result for it.
- `canonical`, for a file that is read: the RFC 8785 canonical JSON of the value read, or `null` when that value has no canonical form (§5). It says what was read without depending on any language's own types.

`text` and `canonical` are a string, or a list of parts to join, where a part is a string or `{"repeat": "[", "times": 64}`.

What the cases cover: bytes that are not UTF-8, in every way UTF-8 can be wrong; a byte order mark; UTF-16; `NaN` and `Infinity`; everything JSON's grammar leaves out (comments, trailing commas, single quotes, leading zeros, control characters in a string, digits that are not ASCII); nesting at 64, 65, 128, 129, a thousand and a hundred thousand levels; brackets inside strings; numbers spelled several ways, too precise for a double, and too large for one; an integer of five thousand digits; two members with one name; `__proto__` as a member name; surrogate pairs and halves of them.

Add a case when you find a file two readers could read differently, with the expected value taken from §12.1, never from the implementation under test.
