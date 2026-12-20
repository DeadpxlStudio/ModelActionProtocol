// =============================================================================
// MAP v0.2 — verification (spec/SPEC-v0.2-draft.md §8–§11)
//
// Three results, never two:
//
//   verified      every check that applies was run, and all passed
//   broken        at least one check failed
//   inconclusive  nothing failed, and at least one check could not be run
//
// A verifier that cannot check something says so. It never rounds
// "could not check" up to verified or down to broken.
// =============================================================================

import { GENESIS_HASH, KeySetSchema, digest, canonical, recordProblems, shapeProblems, uncanonical } from "./record.js";
import type { Entry, EntryOf, KeySet, KeySetRow, LedgerExportV2, Ref, SignedRecord } from "./record.js";
import { verifyDetached } from "./sign.js";

export type Verdict = "verified" | "broken" | "inconclusive";

export type Check =
  // §8 — one ledger
  | "envelope"
  | "shape"
  | "ledger"
  | "sequence"
  | "chain"
  | "hash"
  | "signature"
  | "content"
  | "time"
  | "citations"
  | "closure"
  | "lineage"
  // §9 — across ledgers
  | "handoff"
  | "cited-entry"
  | "scope"
  | "approval";

export interface Finding {
  /** Id of the ledger the finding is about. */
  ledger: string;
  /**
   * Index of the record the finding is about, or of the place where the
   * ledger should hold a record and does not. Absent when the finding is
   * about the ledger as a whole.
   */
  sequence?: number;
  check: Check;
  message: string;
}

export interface LedgerResult {
  ledger: string;
  result: Verdict;
  records: number;
  /** True when the ledger ends in a HEAD with `final: true`. */
  closed: boolean;
  failures: Finding[];
  unchecked: Finding[];
}

export type HandoffState = "offered" | "declined" | "accepted" | "returned" | "closed";

export interface WorkstreamResult {
  result: Verdict;
  ledgers: LedgerResult[];
  /** Every failure, across all ledgers. */
  failures: Finding[];
  /** Every check that could not be run, and why. */
  unchecked: Finding[];
  // What follows is information, not judgement.
  /** Handoffs made under no task: where the workstream's authority starts. */
  roots: Array<{ ledger: string; sequence: number; hash: string; signer: string; to: string }>;
  handoffs: Array<{ ledger: string; sequence: number; hash: string; from: string; to: string; state: HandoffState }>;
  /** Actions that ran and that no human review covers. */
  unreviewed: Array<{ ledger: string; sequence: number; hash: string; tool: string }>;
  /**
   * Actions that ran under no task. No handoff stands behind them and no
   * scope applies to them: they ran on their signer's own authority.
   */
  untasked: Array<{ ledger: string; sequence: number; hash: string; tool: string; signer: string }>;
  /** Ledgers that entries cite and that were not supplied. */
  notSupplied: string[];
  /** Who signed, and whether the key set vouches for the key. */
  signers: Array<{ id: string; type: string; kid: string; trusted: boolean }>;
}

type SignatureStatus = "verified" | "unchecked" | "failed";

interface Checked {
  record: SignedRecord;
  index: number;
  signature: SignatureStatus;
}

interface LedgerPass {
  result: LedgerResult;
  /** Well-formed records, by hash. */
  byHash: Map<string, Checked>;
  /** Well-formed records, in order; a hole where a record was malformed. */
  ordered: Array<Checked | undefined>;
  /** Copies of other ledgers' records carried in `content.cited`, by hash. */
  carried: Map<string, { record: SignedRecord; signature: SignatureStatus; carriedBy: { index: number; actor: string } }>;
}

function keyIndex(keys: KeySet): Map<string, KeySetRow> {
  const parsed = KeySetSchema.safeParse(keys);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`MAP: the key set is malformed: ${issue.path.join(".") || "it"}: ${issue.message}`);
  }
  const index = new Map<string, KeySetRow>();
  for (const row of keys.keys) {
    const seen = index.get(row.kid);
    if (seen !== undefined && (seen.jwk.x !== row.jwk.x || seen.actor.id !== row.actor.id || seen.actor.type !== row.actor.type)) {
      throw new Error(`MAP: the key set has two different rows for kid ${row.kid}`);
    }
    index.set(row.kid, row);
  }
  return index;
}

/** §8, check 6 — the signature, and the key's binding to the actor. */
async function checkSignature(
  record: SignedRecord,
  keys: Map<string, KeySetRow>
): Promise<{ status: SignatureStatus; message?: string }> {
  const { actor } = record.entry;
  const row = keys.get(actor.kid);
  if (row === undefined) {
    return { status: "unchecked", message: `key ${actor.kid} (${actor.id}) is not in the key set` };
  }
  if (row.actor.id !== actor.id || row.actor.type !== actor.type) {
    return {
      status: "failed",
      message: `key ${actor.kid} is bound to ${row.actor.type} ${row.actor.id}, but the entry says ${actor.type} ${actor.id}`,
    };
  }
  const check = await verifyDetached(record.sig, canonical(record.entry), row.jwk, actor.kid);
  return check.ok ? { status: "verified" } : { status: "failed", message: check.reason };
}

/** The entry hashes an entry cites, by field (§3.6). */
function citations(entry: Entry): Array<{ field: string; hash: string; local: boolean }> {
  const cited: Array<{ field: string; hash: string; local: boolean }> = [];
  if (entry.intent?.taskRef !== undefined) cited.push({ field: "intent.taskRef", hash: entry.intent.taskRef, local: false });
  if (entry.intent?.grantRef !== undefined) cited.push({ field: "intent.grantRef", hash: entry.intent.grantRef, local: true });
  switch (entry.kind) {
    case "ACTION":
      if (entry.body.corrects !== undefined) cited.push({ field: "body.corrects", hash: entry.body.corrects, local: true });
      break;
    case "ACCEPT":
      cited.push({ field: "body.accepts", hash: entry.body.accepts, local: false });
      break;
    case "RETURN":
      cited.push({ field: "body.handoff", hash: entry.body.handoff, local: false });
      break;
    case "APPROVAL":
      cited.push({ field: "body.subject", hash: entry.body.subject, local: true });
      break;
    case "REVIEW":
      cited.push({ field: "body.toHash", hash: entry.body.toHash, local: true });
      break;
    case "ROLLBACK":
      cited.push({ field: "body.target", hash: entry.body.target, local: true });
      entry.body.reversed.forEach((row, i) => cited.push({ field: `body.reversed[${i}].entry`, hash: row.entry, local: true }));
      if (entry.body.failed !== undefined) cited.push({ field: "body.failed.entry", hash: entry.body.failed.entry, local: true });
      break;
    default:
      break;
  }
  return cited;
}

const short = (hash: string): string => `${hash.slice(0, 12)}…`;

async function passLedger(exported: unknown, keys: Map<string, KeySetRow>, fallbackId: string): Promise<LedgerPass> {
  const envelope = (typeof exported === "object" && exported !== null ? exported : {}) as Partial<LedgerExportV2>;
  const ledgerId = typeof envelope.ledger === "string" && envelope.ledger.length > 0 ? envelope.ledger : fallbackId;
  const failures: Finding[] = [];
  const unchecked: Finding[] = [];
  const pass: LedgerPass = {
    result: { ledger: ledgerId, result: "verified", records: 0, closed: false, failures, unchecked },
    byHash: new Map(),
    ordered: [],
    carried: new Map(),
  };
  const fail = (check: Check, message: string, sequence?: number) =>
    failures.push(sequence === undefined ? { ledger: ledgerId, check, message } : { ledger: ledgerId, sequence, check, message });
  const skip = (check: Check, message: string, sequence?: number) =>
    unchecked.push(sequence === undefined ? { ledger: ledgerId, check, message } : { ledger: ledgerId, sequence, check, message });

  if (envelope.protocol !== "map") fail("envelope", `protocol is ${JSON.stringify(envelope.protocol)}, not "map"`);
  if (typeof envelope.version !== "string" || !/^0\.2\./.test(envelope.version)) {
    fail("envelope", `version is ${JSON.stringify(envelope.version)}, not 0.2.x`);
  }
  if (typeof envelope.ledger !== "string" || envelope.ledger.length === 0) fail("envelope", "the export names no ledger");
  if (!Array.isArray(envelope.records)) {
    fail("envelope", "the export has no records array");
    pass.result.result = "broken";
    return pass;
  }

  const records: unknown[] = envelope.records;
  pass.result.records = records.length;
  let previousHash: string | undefined = GENESIS_HASH;
  let previousTime: string | undefined;
  let closedAt: number | undefined;

  for (let i = 0; i < records.length; i++) {
    const raw = records[i];
    const rawHash = (raw as { hash?: unknown } | null)?.hash;

    // 1. Shape: the entry first, then the record around it
    const entryProblems = shapeProblems((raw as { entry?: unknown } | null)?.entry);
    const problems = entryProblems.length > 0 ? entryProblems : recordProblems(raw);
    if (problems.length > 0) {
      for (const problem of problems) fail(problem.startsWith("lineage") ? "lineage" : "shape", problem, i);
      pass.ordered.push(undefined);
      // A malformed record still occupies its place in the chain.
      previousHash = typeof rawHash === "string" ? rawHash : undefined;
      previousTime = undefined;
      continue;
    }
    const record = raw as SignedRecord;
    const { entry } = record;

    // 2. Ledger id
    if (entry.ledger !== ledgerId) fail("ledger", `entry belongs to ledger ${entry.ledger}`, i);
    // 3. Sequence
    if (entry.sequence !== i) fail("sequence", `sequence is ${entry.sequence} at position ${i}`, i);
    // 4. Chain
    if (previousHash === undefined) {
      skip("chain", "the previous record is malformed, so the link to it was not checked", i);
    } else if (entry.parentHash !== previousHash) {
      fail("chain", i === 0 ? "the first entry's parentHash is not 64 zeros" : "parentHash is not the previous record's hash", i);
    }
    // 5. Hash
    if (record.hash !== digest(entry)) fail("hash", "hash is not the digest of the entry", i);

    // 6. Signature
    const signature = await checkSignature(record, keys);
    if (signature.status === "failed") fail("signature", signature.message!, i);
    if (signature.status === "unchecked") skip("signature", signature.message!, i);

    // 7. Content
    for (const [key, value] of Object.entries(record.content?.values ?? {})) {
      if (uncanonical(value) !== undefined || digest(value) !== key) {
        fail("content", `content.values[${short(key)}] is not the value that digest names`, i);
      }
    }
    for (const copy of record.content?.cited ?? []) {
      const copyProblems = shapeProblems(copy.entry);
      if (copyProblems.length > 0 || copy.hash !== digest(copy.entry)) {
        fail("content", `carries a copy of ${short(copy.hash)} that is malformed or does not match its hash`, i);
        continue;
      }
      const copySignature = await checkSignature(copy, keys);
      if (copySignature.status === "failed") {
        fail("content", `carries a copy of ${short(copy.hash)} whose signature fails: ${copySignature.message}`, i);
        continue;
      }
      if (copySignature.status === "unchecked") {
        skip("content", `carries a copy of ${short(copy.hash)} whose signature was not checked: ${copySignature.message}`, i);
      }
      pass.carried.set(copy.hash, { record: copy, signature: copySignature.status, carriedBy: { index: i, actor: entry.actor.id } });
    }

    // 8. Time
    if (previousTime !== undefined && entry.timestamp < previousTime) {
      fail("time", `timestamp ${entry.timestamp} is earlier than the previous entry's ${previousTime}`, i);
    }

    // 9. Citations
    const rows = entry.refs ?? [];
    for (const { field, hash, local } of citations(entry)) {
      const earlier = pass.byHash.get(hash);
      if (earlier !== undefined) continue;
      if (local) {
        fail("citations", `${field} does not name an earlier entry of this ledger`, i);
      } else if (!rows.some((row) => row.entryHash === hash && row.ledger !== ledgerId)) {
        fail("citations", `${field} names an entry that is neither earlier in this ledger nor located by refs`, i);
      }
    }
    checkLocalKinds(entry, i, pass, fail);

    // 10. Closure
    if (closedAt !== undefined) fail("closure", `follows the closing HEAD at ${closedAt}`, i);
    if (entry.kind === "HEAD" && entry.body.final === true && closedAt === undefined) closedAt = i;

    const checked: Checked = { record, index: i, signature: signature.status };
    pass.ordered.push(checked);
    if (!pass.byHash.has(record.hash)) pass.byHash.set(record.hash, checked);
    previousHash = record.hash;
    previousTime = entry.timestamp;
  }

  pass.result.closed = closedAt !== undefined && closedAt === records.length - 1;
  return pass;
}

/** §3.6 — what a same-ledger citation must point at. */
function checkLocalKinds(
  entry: Entry,
  i: number,
  pass: LedgerPass,
  fail: (check: Check, message: string, sequence?: number) => void
): void {
  const at = (hash: string): Entry | undefined => pass.byHash.get(hash)?.record.entry;

  const grant = entry.intent?.grantRef === undefined ? undefined : at(entry.intent.grantRef);
  if (grant !== undefined && grant.kind !== "APPROVAL") {
    fail("citations", `intent.grantRef names ${article(grant.kind)}, not an APPROVAL`, i);
  }
  switch (entry.kind) {
    case "ACTION": {
      const corrected = entry.body.corrects === undefined ? undefined : at(entry.body.corrects);
      if (corrected !== undefined && corrected.kind !== "ACTION") {
        fail("citations", `body.corrects names ${article(corrected.kind)}, not an ACTION`, i);
      }
      break;
    }
    case "APPROVAL": {
      const subject = at(entry.body.subject);
      if (subject !== undefined && !(subject.kind === "ACTION" && subject.body.outcome === "held")) {
        fail("citations", "body.subject does not name a held ACTION", i);
      }
      break;
    }
    case "REVIEW": {
      const last = pass.ordered[entry.body.to];
      if (entry.body.to >= i) {
        fail("citations", `reviews through entry ${entry.body.to}, which is not before the review`, i);
      } else if (last === undefined || last.record.hash !== entry.body.toHash) {
        fail("citations", `body.toHash is not the hash of entry ${entry.body.to}`, i);
      }
      break;
    }
    case "ROLLBACK": {
      const rows = [...entry.body.reversed.map((row) => row.entry), ...(entry.body.failed ? [entry.body.failed.entry] : [])];
      for (const hash of rows) {
        const reversed = at(hash);
        if (reversed !== undefined && reversed.kind !== "ACTION") {
          fail("citations", `a rollback reverses actions, and ${short(hash)} is ${article(reversed.kind)}`, i);
        }
      }
      break;
    }
    default:
      break;
  }
}

const article = (kind: string): string => `${/^[AEIOU]/.test(kind) ? "an" : "a"} ${kind}`;

/**
 * §11 — one finding for a ledger, a record and a check. Where several
 * things are wrong under one check, the one finding says each of them.
 * That is what lets two verifiers be compared: they agree when they report
 * the same set of (ledger, sequence, check), whatever their wording.
 */
function merged(findings: Finding[]): Finding[] {
  const byPlace = new Map<string, { finding: Finding; messages: Set<string> }>();
  for (const finding of findings) {
    const key = [finding.ledger, finding.sequence ?? "", finding.check].join("\u0000");
    const seen = byPlace.get(key);
    if (seen === undefined) byPlace.set(key, { finding: { ...finding }, messages: new Set([finding.message]) });
    else seen.messages.add(finding.message);
  }
  return [...byPlace.values()].map(({ finding, messages }) => ({ ...finding, message: [...messages].join("; ") }));
}

function settle(result: LedgerResult): void {
  result.failures = merged(result.failures);
  result.unchecked = merged(result.unchecked);
  result.result = result.failures.length > 0 ? "broken" : result.unchecked.length > 0 ? "inconclusive" : "verified";
}

/**
 * §8 — verify one ledger on its own. The rules that span ledgers, and the
 * rules about handoffs, scope and human decisions, are in `verifyWorkstream`,
 * which also takes a single ledger.
 */
export async function verifyLedger(exported: unknown, keys: KeySet): Promise<LedgerResult> {
  const pass = await passLedger(exported, keyIndex(keys), "(unnamed)");
  settle(pass.result);
  return pass.result;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * §8 and §9 — verify a set of ledgers together: each ledger on its own,
 * then the handoffs between them, lineage and scope, and human decisions.
 */
export async function verifyWorkstream(exports: unknown[], keys: KeySet): Promise<WorkstreamResult> {
  const index = keyIndex(keys);
  const passes: LedgerPass[] = [];
  for (let n = 0; n < exports.length; n++) {
    passes.push(await passLedger(exports[n], index, `(unnamed ${n + 1})`));
  }

  const byId = new Map<string, LedgerPass>();
  for (const pass of passes) {
    const id = pass.result.ledger;
    if (byId.has(id)) {
      pass.result.failures.push({ ledger: id, check: "ledger", message: "two ledgers with this id were supplied" });
    } else {
      byId.set(id, pass);
    }
  }

  const result: WorkstreamResult = {
    result: "verified",
    ledgers: passes.map((pass) => pass.result),
    failures: [],
    unchecked: [],
    roots: [],
    handoffs: [],
    unreviewed: [],
    untasked: [],
    notSupplied: [],
    signers: [],
  };
  const notSupplied = new Set<string>();
  const accepted = new Map<string, string>(); // handoff hash → a ledger that holds its ACCEPT
  // Where each handoff was taken up and where it was declined, in every ledger (§9.1 rules 1 and 2).
  type Place = { ledger: string; sequence: number };
  const takenUp = new Map<string, Place[]>();
  const declined = new Map<string, Place[]>();
  const noted = (places: Map<string, Place[]>, hash: string): Place[] => {
    let list = places.get(hash);
    if (list === undefined) places.set(hash, (list = []));
    return list;
  };
  const returned = new Map<string, "completed" | "failed" | "declined">();
  const closed = new Set<string>(); // handoff hashes whose result was accepted

  for (const pass of byId.values()) {
    const ledgerId = pass.result.ledger;
    const fail = (check: Check, message: string, sequence: number, ledger = ledgerId) =>
      (byId.get(ledger) ?? pass).result.failures.push({ ledger, sequence, check, message });
    const skip = (check: Check, message: string, sequence: number) =>
      pass.result.unchecked.push({ ledger: ledgerId, sequence, check, message });

    /** A copy of a record that some supplied ledger carries, and which ledger that is. */
    const copyOf = (hash: string) => {
      for (const other of byId.values()) {
        const found = other.carried.get(hash);
        if (found !== undefined) return { ...found, carrier: other.result.ledger };
      }
      return undefined;
    };

    /**
     * §9.2 — a record that `row.ledger` should hold and does not. Whoever
     * cites it carries the proof: with a copy the other actor signed, the
     * break is that ledger's; without one, it is the citing ledger's.
     */
    const missing = (hash: string, row: Ref, citing: Checked, what: string): Entry | undefined => {
      const copy = copyOf(hash);
      const signedByAnother =
        copy !== undefined &&
        copy.record.entry.ledger === row.ledger &&
        copy.record.entry.actor.id !== citing.record.entry.actor.id;
      if (copy !== undefined && signedByAnother && copy.signature === "verified") {
        fail(
          "cited-entry",
          `does not hold entry ${short(hash)}, which ${copy.record.entry.actor.id} signed as record ${copy.record.entry.sequence} of this ledger and ledger ${copy.carrier} carries`,
          copy.record.entry.sequence,
          row.ledger
        );
        return copy.record.entry;
      }
      if (copy !== undefined && signedByAnother && copy.signature === "unchecked") {
        skip("cited-entry", `${what} ${short(hash)}, which ledger ${row.ledger} does not hold; the copy carried in ledger ${copy.carrier} is signed by a key that is not in the key set`, citing.index);
        return copy.record.entry;
      }
      fail("cited-entry", `${what} ${short(hash)}, which ledger ${row.ledger} does not hold and nobody can produce`, citing.index);
      return undefined;
    };

    /** §9.2 — one `refs` row: the entry it names and the head it records. Each row of an entry is checked once. */
    const located = new Map<string, Entry | undefined>();
    const locate = (row: Ref, citing: Checked, field: string): Entry | undefined => {
      const key = `${citing.index} ${row.ledger} ${row.entryHash}`;
      if (located.has(key)) return located.get(key);

      let entry: Entry | undefined;
      const home = byId.get(row.ledger);
      if (home === undefined) {
        notSupplied.add(row.ledger);
        const copy = copyOf(row.entryHash);
        if (copy === undefined) {
          skip("cited-entry", `${field} names ${short(row.entryHash)} in ledger ${row.ledger}, which was not supplied`, citing.index);
        } else if (copy.record.entry.ledger !== row.ledger) {
          // The row and the signed copy disagree about where the entry lives, and the copy is the one that is signed.
          fail("cited-entry", `${field} places ${short(row.entryHash)} in ledger ${row.ledger}; the copy it travels with belongs to ledger ${copy.record.entry.ledger}`, citing.index);
        } else {
          entry = copy.record.entry;
        }
      } else {
        const there = home.byHash.get(row.entryHash);
        entry = there !== undefined ? there.record.entry : missing(row.entryHash, row, citing, `${field} names`);
        if (row.head !== undefined && row.head !== row.entryHash) {
          const head = home.byHash.get(row.head);
          if (head === undefined) {
            missing(row.head, row, citing, `records as a head of ledger ${row.ledger}`);
          } else if (there !== undefined && head.index < there.index) {
            fail("cited-entry", `records a head of ledger ${row.ledger} that comes before ${short(row.entryHash)}, the entry it cites there`, citing.index);
          }
        }
      }
      located.set(key, entry);
      return entry;
    };

    /**
     * §9.2 — find the entry a hash names: earlier in this ledger, in another
     * supplied ledger, or in a copy some record carries.
     */
    const resolve = (hash: string, citing: Checked, field: string): Entry | undefined => {
      const here = pass.byHash.get(hash);
      if (here !== undefined && here.index < citing.index) return here.record.entry;
      const row = (citing.record.entry.refs ?? []).find((ref) => ref.entryHash === hash && ref.ledger !== ledgerId);
      if (row === undefined) return undefined; // §8 check 9 has already failed this
      return locate(row, citing, field);
    };

    const acceptedHere = new Map<string, number>();
    const returnedHere = new Map<string, number>();
    const spentApprovals = new Set<string>();
    // Review coverage as a tally of ranges: +1 where a reviewed range starts, −1 after it ends.
    const covered = new Int32Array(pass.ordered.length + 1);
    const unavailableTasks = new Map<string, number>();

    for (const checked of pass.ordered) {
      if (checked === undefined) continue;
      const { record, index: i } = checked;
      const { entry } = record;
      const taskRef = entry.intent?.taskRef;

      // ── the task this entry works under (§9.1 rule 4, §9.3) ────────────────
      let task: EntryOf<"HANDOFF"> | undefined;
      if (taskRef === undefined) {
        if (!sameList(entry.lineage, [entry.actor.id])) {
          fail("lineage", "an entry under no task has a lineage of itself alone", i);
        }
      } else {
        const named = resolve(taskRef, checked, "intent.taskRef");
        if (named === undefined) {
          unavailableTasks.set(taskRef, (unavailableTasks.get(taskRef) ?? 0) + 1);
        } else if (named.kind !== "HANDOFF") {
          fail("handoff", `intent.taskRef names ${article(named.kind)}, not a HANDOFF`, i);
        } else {
          task = named;
          if (task.body.to.id !== entry.actor.id || (task.body.to.kid !== undefined && task.body.to.kid !== entry.actor.kid)) {
            fail("handoff", `works under a handoff addressed to ${task.body.to.id}`, i);
          }
          if (!sameList(entry.lineage, [...task.lineage, entry.actor.id])) {
            fail("lineage", `lineage is not the handoff's (${task.lineage.join(" → ")}) followed by ${entry.actor.id}`, i);
          }
          // §9.1 rule 5 — two claims compared; an expired task can still be handed back
          if (task.body.expires !== undefined && entry.kind !== "RETURN" && entry.timestamp > task.body.expires) {
            fail("handoff", `is dated ${entry.timestamp}, after the handoff expired at ${task.body.expires}`, i);
          }

          const isAccept = entry.kind === "ACCEPT" && entry.body.as === "task";
          const isReturn = entry.kind === "RETURN";
          if (isAccept) {
            if (acceptedHere.has(taskRef)) fail("handoff", "accepts a handoff it has already accepted", i);
            else if (returnedHere.has(taskRef)) fail("handoff", "accepts a handoff it has already handed back", i);
            else acceptedHere.set(taskRef, i);
            noted(takenUp, taskRef).push({ ledger: ledgerId, sequence: i });
            if (!accepted.has(taskRef)) accepted.set(taskRef, ledgerId);
          } else if (isReturn) {
            if (returnedHere.has(taskRef)) fail("handoff", "returns a handoff it has already returned", i);
            else if (entry.body.status === "declined" && acceptedHere.has(taskRef)) fail("handoff", "declines a handoff it accepted", i);
            else if (entry.body.status !== "declined" && !acceptedHere.has(taskRef)) fail("handoff", "returns a handoff it never accepted", i);
            if (!returnedHere.has(taskRef)) returnedHere.set(taskRef, i);
            if (entry.body.status === "declined") noted(declined, taskRef).push({ ledger: ledgerId, sequence: i });
            returned.set(taskRef, entry.body.status);
          } else {
            if (!acceptedHere.has(taskRef)) fail("handoff", "works under a handoff it has not accepted", i);
            else if (returnedHere.has(taskRef)) fail("handoff", "works under a handoff it has already returned", i);
          }

          if (entry.kind === "ACTION" && !task.body.scope.includes(entry.body.tool)) {
            fail("scope", `tool "${entry.body.tool}" is outside the scope it was handed`, i);
          }
          if (entry.kind === "HANDOFF") {
            const widened = entry.body.scope.filter((tool) => !task!.body.scope.includes(tool));
            if (widened.length > 0) fail("scope", `passes on ${widened.map((tool) => `"${tool}"`).join(", ")}, which it was not handed`, i);
            const dropped = (task.body.approval ?? []).filter(
              (tool) => entry.body.scope.includes(tool) && !(entry.body.approval ?? []).includes(tool)
            );
            if (dropped.length > 0) fail("scope", `passes on ${dropped.map((tool) => `"${tool}"`).join(", ")} without the approval it came with`, i);
            if (task.body.expires !== undefined && (entry.body.expires === undefined || entry.body.expires > task.body.expires)) {
              fail("scope", `passes the task on for longer than it was handed it (until ${task.body.expires})`, i);
            }
          }
        }
      }

      // ── per kind ───────────────────────────────────────────────────────────
      if (entry.kind === "HANDOFF") {
        if (taskRef === undefined) {
          result.roots.push({ ledger: ledgerId, sequence: i, hash: record.hash, signer: entry.actor.id, to: entry.body.to.id });
        }
        result.handoffs.push({ ledger: ledgerId, sequence: i, hash: record.hash, from: entry.actor.id, to: entry.body.to.id, state: "offered" });
      }

      if (entry.kind === "ACCEPT" && entry.body.as === "result") {
        const answer = resolve(entry.body.accepts, checked, "body.accepts");
        if (answer !== undefined && answer.kind !== "RETURN") {
          fail("handoff", `accepts ${article(answer.kind)} as a result; a result is a RETURN`, i);
        } else if (answer !== undefined) {
          const own = pass.byHash.get(answer.body.handoff);
          const handoff = own !== undefined && own.index < i ? own.record.entry : undefined;
          if (handoff === undefined || handoff.kind !== "HANDOFF" || handoff.actor.id !== entry.actor.id) {
            fail("handoff", "accepts a result for a handoff this actor did not make in this ledger", i);
          } else {
            if (handoff.body.to.id !== answer.actor.id) {
              fail("handoff", `accepts a result signed by ${answer.actor.id}; the handoff was addressed to ${handoff.body.to.id}`, i);
            }
            if (handoff.intent?.taskRef !== taskRef || !sameList(handoff.lineage, entry.lineage)) {
              fail("handoff", "taking delivery belongs to the task, and carries the lineage, of the handoff it closes", i);
            }
            closed.add(answer.body.handoff);
          }
        }
      }

      // ── §3.6 — a row no member cites is a witness, and is checked all the same ──
      for (const row of entry.refs ?? []) {
        if (row.ledger !== ledgerId) locate(row, checked, "refs");
      }

      // §4.6 — a review covers the range it names only if it could have seen
      // it: the range ends before the review, at the record `toHash` names.
      if (entry.kind === "REVIEW" && checked.signature === "verified") {
        const { from, to, toHash } = entry.body;
        if (to < i && pass.ordered[to]?.record.hash === toHash) {
          covered[from] += 1;
          covered[to + 1] -= 1;
        }
      }

      // ── §9.4 — an action that needs approval ───────────────────────────────
      if (entry.kind === "ACTION" && entry.body.outcome !== "held") {
        const needs =
          entry.body.reversal?.strategy === "ESCALATE" || (task?.body.approval ?? []).includes(entry.body.tool);
        if (needs) {
          const grant = entry.intent?.grantRef === undefined ? undefined : pass.byHash.get(entry.intent.grantRef);
          const approval = grant?.record.entry;
          if (approval === undefined || approval.kind !== "APPROVAL" || grant!.index >= i) {
            fail("approval", `"${entry.body.tool}" needs a human approval and names none`, i);
          } else {
            const subject = pass.byHash.get(approval.body.subject)?.record.entry;
            if (approval.body.decision !== "approved") {
              fail("approval", `"${entry.body.tool}" ran on an approval that was ${approval.body.decision}`, i);
            } else if (
              subject === undefined ||
              subject.kind !== "ACTION" ||
              subject.body.outcome !== "held" ||
              subject.actor.id !== entry.actor.id ||
              subject.body.tool !== entry.body.tool ||
              subject.body.input !== entry.body.input ||
              subject.intent?.taskRef !== taskRef
            ) {
              fail("approval", "the approval it names was given for a different action", i);
            } else if (spentApprovals.has(grant!.record.hash)) {
              fail("approval", "the approval it names has already been used", i);
            } else if (grant!.signature === "unchecked") {
              skip("approval", "the approval it names is signed by a key that is not in the key set", i);
            }
            spentApprovals.add(grant!.record.hash);
          }
        }
      }
    }

    for (const [taskRef, count] of unavailableTasks) {
      // resolve() has already said why; say what was lost.
      pass.result.unchecked.push({
        ledger: ledgerId,
        check: "scope",
        message: `${count} ${count === 1 ? "entry works" : "entries work"} under handoff ${short(taskRef)}, which is not available: lineage, scope and approval were not checked for ${count === 1 ? "it" : "them"}`,
      });
    }

    let reviews = 0; // how many verified reviews cover the record at hand
    for (let n = 0; n < pass.ordered.length; n++) {
      reviews += covered[n];
      const checked = pass.ordered[n];
      if (checked === undefined) continue;
      const { entry } = checked.record;
      if (entry.kind !== "ACTION" || entry.body.outcome === "held") continue;
      if (reviews === 0) {
        result.unreviewed.push({ ledger: ledgerId, sequence: n, hash: checked.record.hash, tool: entry.body.tool });
      }
      if (entry.intent?.taskRef === undefined) {
        result.untasked.push({ ledger: ledgerId, sequence: n, hash: checked.record.hash, tool: entry.body.tool, signer: entry.actor.id });
      }
    }
  }

  // ── §9.1 rules 1 and 2, across ledgers ───────────────────────────────────────
  // A task is taken up once, in one ledger, and a task that was declined was
  // never taken up. Nothing orders two ledgers, so nothing says which of two
  // such entries came first: each is a failure where it stands, whatever
  // order the ledgers were supplied in.
  const failAt = (place: Place, message: string) =>
    byId.get(place.ledger)!.result.failures.push({ ledger: place.ledger, sequence: place.sequence, check: "handoff", message });
  const elsewhere = (places: Place[] | undefined, here: string): string[] =>
    [...new Set((places ?? []).map((place) => place.ledger).filter((ledger) => ledger !== here))].sort();
  for (const [hash, places] of takenUp) {
    for (const place of places) {
      const also = elsewhere(places, place.ledger);
      if (also.length > 0) failAt(place, `accepts a handoff that is also accepted in ledger ${also.join(", ")}`);
      const refused = elsewhere(declined.get(hash), place.ledger);
      if (refused.length > 0) failAt(place, `accepts a handoff that is declined in ledger ${refused.join(", ")}`);
    }
  }
  for (const [hash, places] of declined) {
    for (const place of places) {
      const taken = elsewhere(takenUp.get(hash), place.ledger);
      if (taken.length > 0) failAt(place, `declines a handoff that is accepted in ledger ${taken.join(", ")}`);
    }
  }

  // ── derived state and the verdict ───────────────────────────────────────────
  for (const handoff of result.handoffs) {
    const answer = returned.get(handoff.hash);
    handoff.state = closed.has(handoff.hash)
      ? "closed"
      : answer === "declined"
        ? "declined"
        : answer !== undefined
          ? "returned"
          : accepted.has(handoff.hash)
            ? "accepted"
            : "offered";
  }

  const seen = new Map<string, { id: string; type: string; kid: string; trusted: boolean }>();
  for (const pass of passes) {
    for (const checked of pass.ordered) {
      if (checked === undefined) continue;
      const { actor } = checked.record.entry;
      const key = `${actor.kid}\u0000${actor.id}`;
      if (!seen.has(key)) seen.set(key, { id: actor.id, type: actor.type, kid: actor.kid, trusted: index.has(actor.kid) });
    }
    settle(pass.result);
    result.failures.push(...pass.result.failures);
    result.unchecked.push(...pass.result.unchecked);
  }
  result.signers = [...seen.values()];
  result.notSupplied = [...notSupplied].sort();
  // §11 — a cited ledger that was not supplied is a check that was not run,
  // even when every entry cited from it travelled as a copy that verifies.
  for (const id of result.notSupplied) {
    result.unchecked.push({
      ledger: id,
      check: "cited-entry",
      message: `ledger ${id} is cited and was not supplied: its chain, and whether it still holds the entries cited from it, were not checked`,
    });
  }
  result.result = result.failures.length > 0 ? "broken" : result.unchecked.length > 0 ? "inconclusive" : "verified";
  return result;
}
