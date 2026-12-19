// =============================================================================
// State Snapshot — Capture and hash environment state
//
// Before every agent action, the full state is serialized and hashed.
// The serialization is RFC 8785 (JCS) JSON canonicalization, which produces
// byte-identical output across implementations regardless of insertion order,
// number representation quirks, or unicode normalization differences.
//
// SHA-256 over JCS-canonical bytes is the hash used for both state hashes and
// entry hashes. See spec/SPEC.md §5–6.
// =============================================================================

import { createHash } from "crypto";
import canonicalize from "canonicalize";

/**
 * Compute SHA-256 hex digest of a UTF-8 string.
 */
export function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * RFC 8785 canonicalization of arbitrary JSON-compatible data.
 *
 * Returns the canonical JSON string. For `undefined` input, returns
 * `undefined` (matches JCS behavior — `undefined` is not JSON).
 */
export function serializeState(state: unknown): string {
  return canonicalize(state) ?? "";
}

/**
 * How deep a value the ledger records may nest: 64 levels of arrays and
 * objects, the value itself counted when it is one.
 *
 * A ledger is read by more than one program, and each gives up at a depth of
 * its own: this engine where its stack ends, which moves with the call that
 * is under way, and pydantic's JSON reader, which reads an exported ledger
 * in Python in one call, at 200 levels. Without a fixed bound a value could be hashed
 * at one point of a call and not at the next, and an entry written here
 * could not be loaded there. So a value nested deeper than this is not
 * recorded as it is. The LLM critics hold a model's reply to the same bound.
 *
 * The bound is on what is written. A ledger that already holds a deeper
 * value (one from an earlier version, or from the Python package) is read,
 * verified and rolled back as before, and the ROLLBACK entry of such a
 * rollback carries the deep state it sets back (see `snapshotOfRecorded`).
 */
export const MAX_NESTING = 64;

const TOO_DEEP = `nested deeper than ${MAX_NESTING} levels`;

/** Whether the arrays and objects of `value`, a JSON copy, nest deeper than `levels`. */
function nestsDeeperThan(value: unknown, levels: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (levels <= 0) return true;
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    if (nestsDeeperThan(item, levels - 1)) return true;
  }
  return false;
}

/** What MAP throws for a value JSON cannot hold exactly. */
class NotJson extends TypeError {}

/**
 * Whether `value` holds a reference back to a value that encloses it.
 * `open` holds the values being walked, and `closed` those walked through
 * with no cycle found: a value met twice is a cycle only if it is still open.
 */
function holdsCycle(value: unknown, open = new Set<unknown>(), closed = new Set<unknown>()): boolean {
  if (typeof value !== "object" || value === null || closed.has(value)) return false;
  if (open.has(value)) return true;
  open.add(value);
  for (const item of Object.values(value)) {
    if (holdsCycle(item, open, closed)) return true;
  }
  closed.add(value);
  return false;
}

/**
 * JSON.stringify, with a cycle reported in one line and in the same words on
 * every engine. An entry's reason quotes this message, and an engine's own
 * runs to several lines and names the caller's classes and properties.
 */
function jsonText(value: unknown, replacer?: (key: string, item: unknown) => unknown): string | undefined {
  try {
    return JSON.stringify(value, replacer);
  } catch (error) {
    let cyclic = false;
    try {
      cyclic = error instanceof TypeError && !(error instanceof NotJson) && holdsCycle(value);
    } catch {
      // not something that can be walked: the engine's error stands
    }
    if (cyclic) throw new NotJson("a cycle is not JSON", { cause: error });
    throw error;
  }
}

/**
 * A copy of `value` made of JSON and nothing else: what a store would hold.
 *
 * The ledger records copies, and hands copies to the critic, the reversers
 * and `setState`, so that nothing done to the original afterwards, and
 * nothing one of those does to what it is given, changes an entry. (The
 * entries `getEntries()` returns and events carry are the ledger's own. And
 * one value is not copied when it arrives: a tool's output that JSON cannot
 * hold, which is written in reduced form as it is when its entry is.)
 *
 * Throws a TypeError for what JSON cannot hold exactly: a number that is not
 * finite (JSON.stringify would write null without a word), a BigInt, a
 * cycle. Everything else comes out as JSON writes it: a Date as its ISO
 * string, a Map or a Set as an empty object, a member that is undefined or a
 * function not at all.
 */
export function jsonCopy<T>(value: T): T {
  if (value === undefined) return value;
  const text = jsonText(value, (_key, item: unknown) => {
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw new NotJson(`${String(item)} is not a JSON number`);
    }
    if (typeof item === "bigint") {
      throw new NotJson("a BigInt is not a JSON number");
    }
    return item;
  });
  return (text === undefined ? undefined : JSON.parse(text)) as T;
}

/**
 * `jsonCopy`, for a value on its way into the ledger: it also has to nest no
 * deeper than `MAX_NESTING`. Throws a RangeError when it nests deeper, and
 * whatever `jsonCopy` throws.
 *
 * `around` is how many objects of the ledger's own wrap the values the bound
 * is for: an action is one object around its input, its output and its
 * captured state, and a critic's result two around a correction's input.
 */
export function recordCopy<T>(value: T, around = 0): T {
  const copy = jsonCopy(value);
  if (nestsDeeperThan(copy, MAX_NESTING + around)) throw new RangeError(TOO_DEEP);
  return copy;
}

/** A state as the ledger holds it: a copy of it, and the hash of that copy. */
export interface StateSnapshot {
  /** A deep copy of the state, as JSON holds it */
  serialized: unknown;
  /** SHA-256 of the copy's canonical form */
  hash: string;
}

function snapshotOf(state: unknown, bounded: boolean): StateSnapshot {
  const text = state === undefined ? undefined : jsonText(state);
  const serialized: unknown = text === undefined ? undefined : JSON.parse(text);
  if (bounded && nestsDeeperThan(serialized, MAX_NESTING)) throw new RangeError(TOO_DEEP);
  const hash = sha256(serializeState(serialized));
  return { serialized, hash };
}

/**
 * Capture a full state snapshot: deep-clone the value (for storage) and
 * hash its canonical form (for the ledger).
 *
 * The copy is what JSON makes of the state: a Date becomes its ISO string, a
 * Map or a Set an empty object, a number that is not finite null. A state
 * JSON cannot write at all (it holds a BigInt or a cycle) throws, and so
 * does one nested deeper than `MAX_NESTING`.
 */
export function captureSnapshot(state: unknown): StateSnapshot {
  return snapshotOf(state, true);
}

/**
 * `captureSnapshot`, for a state taken from an entry the ledger already
 * holds: a fresh copy and its hash, however deep it nests. A rollback writes
 * such states into its own entry, and has to be able to for a ledger written
 * before there was a bound.
 */
export function snapshotOfRecorded(state: unknown): StateSnapshot {
  return snapshotOf(state, false);
}

/**
 * Compute a ledger entry hash from its components (per spec §6.2).
 *
 * Hash = SHA-256(JCS({ sequence, action, stateBefore, stateAfter, parentHash, critic }))
 *
 * JCS sorts keys lexicographically, so the order in which we construct the
 * payload object is irrelevant. Cross-language conformance follows from the
 * canonicalization, not from object construction discipline.
 */
export function computeEntryHash(
  sequence: number,
  action: unknown,
  stateBefore: string,
  stateAfter: string,
  parentHash: string,
  critic?: unknown
): string {
  const payload = { sequence, action, stateBefore, stateAfter, parentHash, critic };
  return sha256(serializeState(payload));
}

/**
 * Verify the integrity of a ledger chain (per spec §7).
 * Returns the index of the first corrupted entry if tampered.
 */
export function verifyChain(
  entries: Array<{
    sequence: number;
    action: unknown;
    stateBefore: string;
    stateAfter: string;
    parentHash: string;
    hash: string;
    critic?: unknown;
  }>
): { valid: boolean; corruptedAt?: number } {
  const GENESIS_HASH = "0".repeat(64);

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];

    if (entry.sequence !== i) {
      return { valid: false, corruptedAt: i };
    }

    if (i === 0 && entry.parentHash !== GENESIS_HASH) {
      return { valid: false, corruptedAt: 0 };
    }

    if (i > 0 && entry.parentHash !== entries[i - 1].hash) {
      return { valid: false, corruptedAt: i };
    }

    const expectedHash = computeEntryHash(
      entry.sequence,
      entry.action,
      entry.stateBefore,
      entry.stateAfter,
      entry.parentHash,
      entry.critic
    );

    if (entry.hash !== expectedHash) {
      return { valid: false, corruptedAt: i };
    }
  }

  return { valid: true };
}
