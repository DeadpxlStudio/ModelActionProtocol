// =============================================================================
// MAP v0.2 — records (spec/SPEC-v0.2-draft.md §3–§6)
//
// A record is an entry, its hash, its signature and, optionally, the content
// the entry commits to. The whole entry is hashed and signed: there is no
// list of hashed fields to get wrong.
// =============================================================================

import { z } from "zod";
import canonicalize from "canonicalize";
import { sha256 } from "../snapshot.js";
import { signDetached, thumbprint } from "./sign.js";
import type { PrivateJwk, PublicJwk } from "./sign.js";

export const MAP_V2_VERSION = "0.2.0";
export const GENESIS_HASH = "0".repeat(64);

// ─── schemas ────────────────────────────────────────────────────────────────

const Digest = z.string().regex(/^[0-9a-f]{64}$/, "expected 64 lowercase hex characters");
const Timestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "expected YYYY-MM-DDTHH:MM:SS.sssZ");
const Name = z.string().min(1);

/** How many Unicode code points a well-formed string holds. */
function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

// §3.2 — 1 to 128 code points, so that every implementation counts alike.
const LedgerId = z
  .string()
  .min(1)
  .refine((id) => codePoints(id) <= 128, "expected at most 128 characters");

export const ActorSchema = z
  .object({
    id: Name,
    type: z.enum(["agent", "human", "service"]),
    kid: Name,
    onBehalfOf: Name.optional(),
  })
  .strict();

export const IntentSchema = z
  .object({
    goal: z.string().optional(),
    taskRef: Digest.optional(),
    grantRef: Digest.optional(),
    inputDigests: z.array(Digest).optional(),
  })
  .strict();

export const RefSchema = z
  .object({ ledger: LedgerId, entryHash: Digest, head: Digest.optional() })
  .strict();

const ReversalStrategy = z.enum(["COMPENSATE", "RESTORE", "ESCALATE"]);

const ActionBody = z
  .object({
    tool: Name,
    input: Digest,
    outcome: z.enum(["executed", "failed", "held"]),
    output: Digest.optional(),
    stateBefore: Digest,
    stateAfter: Digest,
    reversal: z.object({ strategy: ReversalStrategy, captured: Digest.optional() }).strict().optional(),
    critic: z
      .object({
        verdict: z.enum(["PASS", "CORRECTED", "FLAGGED"]),
        reason: z.string(),
        model: z.string().optional(),
        correction: z.object({ tool: Name, input: Digest }).strict().optional(),
      })
      .strict()
      .optional(),
    corrects: Digest.optional(),
  })
  .strict();

const HandoffBody = z
  .object({
    to: z.object({ id: Name, kid: Name.optional() }).strict(),
    task: Digest,
    scope: z.array(Name),
    approval: z.array(Name).optional(),
    expires: Timestamp.optional(),
  })
  .strict();

const AcceptBody = z.object({ accepts: Digest, as: z.enum(["task", "result"]) }).strict();

const ReturnBody = z
  .object({
    handoff: Digest,
    status: z.enum(["completed", "failed", "declined"]),
    result: Digest.optional(),
  })
  .strict();

const ApprovalBody = z
  .object({ subject: Digest, decision: z.enum(["approved", "rejected"]), note: z.string().optional() })
  .strict();

const ReviewBody = z
  .object({
    from: z.number().int().min(0),
    to: z.number().int().min(0),
    toHash: Digest,
    verdict: z.enum(["accepted", "disputed"]),
    note: z.string().optional(),
  })
  .strict();

const RollbackBody = z
  .object({
    target: Digest,
    reversed: z.array(
      z
        .object({ entry: Digest, strategy: z.enum(["RESTORE", "COMPENSATE"]), result: Digest.optional() })
        .strict()
    ),
    failed: z.object({ entry: Digest, reason: z.string() }).strict().optional(),
    stateAfter: Digest,
  })
  .strict();

const HeadBody = z.object({ final: z.literal(true).optional() }).strict();

const common = {
  v: z.literal("0.2"),
  ledger: LedgerId,
  sequence: z.number().int().min(0),
  parentHash: Digest,
  timestamp: Timestamp,
  actor: ActorSchema,
  lineage: z.array(Name).min(1),
  intent: IntentSchema.optional(),
  refs: z.array(RefSchema).optional(),
  ext: z.record(z.string(), z.unknown()).optional(),
};

export const EntrySchema = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("ACTION"), body: ActionBody }).strict(),
  z.object({ ...common, kind: z.literal("HANDOFF"), body: HandoffBody }).strict(),
  z.object({ ...common, kind: z.literal("ACCEPT"), body: AcceptBody }).strict(),
  z.object({ ...common, kind: z.literal("RETURN"), body: ReturnBody }).strict(),
  z.object({ ...common, kind: z.literal("APPROVAL"), body: ApprovalBody }).strict(),
  z.object({ ...common, kind: z.literal("REVIEW"), body: ReviewBody }).strict(),
  z.object({ ...common, kind: z.literal("ROLLBACK"), body: RollbackBody }).strict(),
  z.object({ ...common, kind: z.literal("HEAD"), body: HeadBody }).strict(),
]);

export type Actor = z.infer<typeof ActorSchema>;
export type Intent = z.infer<typeof IntentSchema>;
export type Ref = z.infer<typeof RefSchema>;
export type Entry = z.infer<typeof EntrySchema>;
export type Kind = Entry["kind"];
/** Entries by kind. A lookup, so that `SignedRecord<"HANDOFF">` is a `SignedRecord`. */
type EntryByKind = { [E in Entry as E["kind"]]: E };
export type EntryOf<K extends Kind> = EntryByKind[K];

/** Values an entry commits to by digest, and copies of records it cites. */
export interface Content {
  values?: Record<string, unknown>;
  cited?: SignedRecord[];
}

/** One element of a v0.2 ledger. */
export interface SignedRecord<K extends Kind = Kind> {
  entry: EntryOf<K>;
  hash: string;
  sig: string;
  content?: Content;
}

// A carried copy is a record without its content (§3.7): the entry, its hash
// and its signature are what prove it, and a copy that carried copies of its
// own would nest without end.
const CopySchema = z.object({ entry: EntrySchema, hash: Digest, sig: z.string() }).strict();

const ContentSchema = z
  .object({
    values: z.record(Digest, z.unknown()).optional(),
    cited: z.array(CopySchema).optional(),
  })
  .strict();

export const RecordSchema: z.ZodType<SignedRecord> = z
  .object({ entry: EntrySchema, hash: Digest, sig: z.string(), content: ContentSchema.optional() })
  .strict() as unknown as z.ZodType<SignedRecord>;

/**
 * Check a record's own members (§3.1): `entry`, `hash`, `sig` and `content`.
 * Returns the problems found. The entry's own rules are `shapeProblems`.
 */
export function recordProblems(candidate: unknown): string[] {
  const parsed = RecordSchema.safeParse(candidate);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `${issue.path.length ? issue.path.join(".") : "record"}: ${issue.message}`);
  }
  // The schema library steps over a member named `__proto__` when it reads a
  // lookup, so the keys of `content.values` are checked here as well.
  const values = (candidate as { content?: { values?: Record<string, unknown> } }).content?.values;
  return Object.keys(values ?? {})
    .filter((key) => !/^[0-9a-f]{64}$/.test(key))
    .map((key) => `content.values.${key}: is not a digest`);
}

/** A public key and the actor it speaks for (§7). */
export interface KeySetRow {
  kid: string;
  actor: { id: string; type: Actor["type"] };
  jwk: PublicJwk;
}

export interface KeySet {
  keys: KeySetRow[];
}

// A key set is the verifier's own trust decision, but it can arrive from
// outside (a file, or the keys an export embeds), so it is read as strictly
// as a ledger is. Rows and keys may carry members MAP does not use.
export const KeySetSchema = z.looseObject({
  keys: z.array(
    z.looseObject({
      kid: Name,
      actor: z.looseObject({ id: Name, type: z.enum(["agent", "human", "service"]) }),
      jwk: z.looseObject({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() }),
    })
  ),
});

/** The v0.2 export envelope (§12): one file, one ledger. */
export interface LedgerExportV2 {
  protocol: "map";
  version: string;
  ledger: string;
  records: SignedRecord[];
  keys?: KeySetRow[];
}

// ─── shape rules a schema cannot say (§3, §4) ───────────────────────────────

/**
 * Check an entry against §3 and §4. Returns the problems found; an empty
 * list means the entry is well formed.
 */
export function shapeProblems(candidate: unknown): string[] {
  // First, and before anything walks the value: an entry that cannot be
  // canonicalized cannot be hashed, so it has no place in a chain (§5).
  const reason = uncanonical(candidate);
  if (reason !== undefined) return [`entry: ${reason}`];

  const parsed = EntrySchema.safeParse(candidate);
  if (!parsed.success) {
    return parsed.error.issues.map(
      (issue) => `${issue.path.length ? issue.path.join(".") : "entry"}: ${issue.message}`
    );
  }
  const entry = parsed.data;
  const problems: string[] = [];

  if (entry.lineage[entry.lineage.length - 1] !== entry.actor.id) {
    problems.push("lineage: the last element is not actor.id");
  }

  switch (entry.kind) {
    case "ACTION":
      if (entry.body.outcome === "held") {
        if (entry.body.output !== undefined) problems.push("body.output: a held action has no output");
        if (entry.body.stateAfter !== entry.body.stateBefore) {
          problems.push("body.stateAfter: a held action leaves the state as it was");
        }
      }
      break;
    case "HANDOFF": {
      const scope = new Set(entry.body.scope);
      if (scope.size !== entry.body.scope.length) problems.push("body.scope: duplicates");
      const approval = entry.body.approval ?? [];
      if (new Set(approval).size !== approval.length) problems.push("body.approval: duplicates");
      if (approval.some((tool) => !scope.has(tool))) {
        problems.push("body.approval: holds a name that is not in body.scope");
      }
      break;
    }
    case "ACCEPT":
      if (entry.body.as === "task" && entry.intent?.taskRef !== entry.body.accepts) {
        problems.push("intent.taskRef: accepting a task, it must equal body.accepts");
      }
      break;
    case "RETURN":
      if (entry.intent?.taskRef !== entry.body.handoff) {
        problems.push("intent.taskRef: it must equal body.handoff");
      }
      break;
    case "APPROVAL":
    case "REVIEW":
      if (entry.actor.type !== "human") {
        problems.push(`actor.type: ${entry.kind === "APPROVAL" ? "an approval" : "a review"} is signed by a human`);
      }
      if (entry.kind === "REVIEW" && entry.body.to < entry.body.from) {
        problems.push("body.to: earlier than body.from");
      }
      break;
    default:
      break;
  }
  return problems;
}

// ─── digests ────────────────────────────────────────────────────────────────

/** §5 — the deepest a value may nest: an entry, or a value an entry commits to. */
export const MAX_DEPTH = 64;

/** Whether a string is well-formed UTF-16: no surrogate without its pair. */
function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit > 0xdbff) return false; // a low surrogate with no high one before it
    const next = text.charCodeAt(i + 1); // NaN past the end
    if (!(next >= 0xdc00 && next <= 0xdfff)) return false; // a high surrogate alone
    i++;
  }
  return true;
}

/**
 * §5 — why a JSON value has no canonical form, or `undefined` when it has
 * one. For a value as a parser returns it.
 *
 * RFC 8785 §3.1 takes I-JSON only: every number a finite double, every
 * string expressible as Unicode. MAP adds a limit on nesting, so that no
 * value a verifier is handed can exhaust it. A verifier asks this before it
 * hashes anything it did not write.
 */
export function uncanonical(value: unknown): string | undefined {
  return walk(value, 0);
}

function walk(value: unknown, depth: number): string | undefined {
  switch (typeof value) {
    case "string":
      return wellFormed(value) ? undefined : "holds a string that is not well-formed Unicode";
    case "number":
      return Number.isFinite(value) ? undefined : "holds a number that is not finite";
    case "boolean":
      return undefined;
    case "object":
      break;
    default:
      return "holds a value that is not JSON";
  }
  if (value === null) return undefined;
  if (depth >= MAX_DEPTH) return `nests deeper than ${MAX_DEPTH} levels`;
  if (Array.isArray(value)) {
    for (const item of value) {
      const reason = walk(item, depth + 1);
      if (reason !== undefined) return reason;
    }
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return "holds a value that is not JSON";
  for (const key of Object.keys(value)) {
    if (!wellFormed(key)) return "holds a member name that is not well-formed Unicode";
    const reason = walk((value as Record<string, unknown>)[key], depth + 1);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/**
 * RFC 8785 canonical JSON of a value. Throws for a value that has no
 * canonical form (§5), so that nobody signs one by accident.
 */
export function canonical(value: unknown): string {
  // `canonicalize` writes what JSON.stringify would keep: it leaves out
  // members that are undefined and calls toJSON. It refuses NaN, Infinity
  // and cycles.
  const text = canonicalize(value);
  if (text === undefined) throw new TypeError("MAP: undefined is not a JSON value and has no digest");
  // What it wrote is what a verifier will read, so that is what is checked.
  const reason = uncanonical(JSON.parse(text));
  if (reason !== undefined) throw new TypeError(`MAP: the value ${reason} and has no digest`);
  return text;
}

/** §5 — SHA-256 of the canonical JSON of a value, as lowercase hex. */
export function digest(value: unknown): string {
  return sha256(canonical(value));
}

// ─── signing ────────────────────────────────────────────────────────────────

/** Whoever signs entries: an actor and the means to sign as it. */
export interface Signer {
  readonly actor: Actor;
  sign(payload: string): Promise<string>;
}

/**
 * A signer that holds its private key in memory. `kid` defaults to the
 * key's RFC 7638 thumbprint.
 */
export function createSigner(
  actor: { id: string; type: Actor["type"]; kid?: string; onBehalfOf?: string },
  privateJwk: PrivateJwk
): Signer {
  const kid = actor.kid ?? thumbprint(privateJwk);
  const full: Actor = { id: actor.id, type: actor.type, kid };
  if (actor.onBehalfOf !== undefined) full.onBehalfOf = actor.onBehalfOf;
  return {
    actor: full,
    sign: (payload) => signDetached(payload, privateJwk, kid),
  };
}

/** The key set row that lets a verifier trust this signer's entries. */
export function keySetRow(signer: Signer, publicJwk: PublicJwk): KeySetRow {
  return {
    kid: signer.actor.kid,
    actor: { id: signer.actor.id, type: signer.actor.type },
    jwk: { kty: "OKP", crv: "Ed25519", x: publicJwk.x },
  };
}

/** §6 — hash and sign an entry. */
export async function seal<K extends Kind>(
  entry: EntryOf<K>,
  signer: Signer,
  content?: Content
): Promise<SignedRecord<K>> {
  if (entry.actor.kid !== signer.actor.kid || entry.actor.id !== signer.actor.id) {
    throw new Error("MAP: the entry's actor is not the signer");
  }
  const payload = canonical(entry);
  const record: SignedRecord<K> = { entry, hash: sha256(payload), sig: await signer.sign(payload) };
  if (content !== undefined && (content.values !== undefined || content.cited !== undefined)) {
    record.content = content;
  }
  return record;
}

/** The time now, in the one form §3.2 allows. */
export function timestampNow(): string {
  return new Date().toISOString();
}
