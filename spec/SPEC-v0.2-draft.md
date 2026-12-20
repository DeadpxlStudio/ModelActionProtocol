# Model Action Protocol (MAP) — Specification v0.2 (working draft)

**Version:** 0.2.0-draft.1
**Status:** Working draft. Not frozen. Everything here can still change, and nothing in it binds an implementation until `spec/fixtures/v0.2/` is published.
**Last updated:** 2026-12-19
**Supersedes:** nothing. [v0.1](SPEC.md) stays in force, and a v0.2 verifier keeps reading v0.1 ledgers (§13).

---

## 1. What v0.2 is for

A v0.1 ledger proves that its entries are consistent with each other. It does
not prove who wrote them, when, on whose authority, or whether a human
decided anything, because those fields sit outside the hash and nothing is
signed (v0.1 §6.2, §10.2). And it describes one agent. When a workstream
passes from one agent to another, v0.1 has nothing to say about the crossing.

v0.2 is the smallest change that makes a ledger a record more than one party
can rely on:

| v0.1 | v0.2 |
|---|---|
| Nothing is signed. Whoever holds the ledger can rewrite it and recompute every hash | Every entry is signed by the key of whoever wrote it (§6) |
| Who, when and approval are outside the hash | The whole entry is hashed. There is no list of hashed fields to get wrong (§3.2) |
| The agent's goal is not recorded | Each entry carries its intent: the goal, the task, and what the agent was shown (§3.4) |
| `approval` is a field anyone can edit | A human decision is an entry signed by a key the human holds (§4.5, §4.6) |
| `status` is rewritten on rollback | Nothing is rewritten. Status is derived from later entries (§10) |
| One ledger, one agent | A handoff is committed in both agents' ledgers, each citing the other (§4.2–§4.4, §9) |
| Valid or invalid | Verified, broken, or inconclusive, with what could not be checked listed (§11) |
| Snapshots in an export are not checked | Any content a record carries must match the digest the entry commits to (§3.7, §8) |

What v0.2 still does not do is in §14. Read that section before relying on it.

---

## 2. Conformance language and terminology

**MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT** and **MAY** are used as in
RFC 2119 and RFC 8174.

- **Entry.** The signed object: one thing that happened, said by one actor.
- **Record.** An entry together with its hash, its signature and, optionally,
  the content the entry commits to (§3.1). A ledger is made of records.
- **Ledger.** An ordered sequence of records forming one hash chain,
  identified by a ledger id. A ledger MAY hold entries signed by more than
  one actor.
- **Actor.** Whoever signs an entry: an agent, a human, or a service.
- **Digest.** The SHA-256 of the canonical JSON of a value, as 64 lowercase
  hexadecimal characters (§5).
- **Handoff.** One actor passing a task to another, with a scope.
- **Workstream.** A set of ledgers connected by handoffs.
- **Key set.** The public keys a verifier has been told to trust, each bound
  to an actor (§7).

---

## 3. Data model

Field names are case-sensitive. An optional member that is absent **MUST** be
omitted, never written as `null`. Where a value is "any JSON value", `null`
is a value (v0.1 §5.1.1).

### 3.1 Record

```
{
  "entry":   <Entry>,
  "hash":    <digest of the entry>,
  "sig":     <detached JWS over the entry>,
  "content": <Content> (optional)
}
```

`hash` and `sig` are computed from `entry` alone (§6). `content` is covered
by neither: it can be withheld, or removed later, without touching the
chain. What it may hold, and how it is checked, is in §3.7.

A record **MUST NOT** have any other member. There is no `status` and no
`approval`: nothing about a record changes after it is written.

### 3.2 Entry

```
{
  "v":          "0.2",
  "ledger":     <string>,
  "sequence":   <integer ≥ 0>,
  "parentHash": <digest>,
  "timestamp":  <timestamp>,
  "kind":       <Kind>,
  "actor":      <Actor>,
  "lineage":    [<actor id>, …],
  "intent":     <Intent> (optional),
  "body":       <object, by kind — §4>,
  "refs":       [<Ref>, …] (optional),
  "ext":        <object> (optional)
}
```

The entire entry is hashed and signed. An entry **MUST NOT** have a member
this specification does not define; extensions go under `ext`, which is
hashed and signed like everything else and which a verifier otherwise
ignores.

- `v` is the constant string `"0.2"`.
- `ledger` is the id of the ledger the entry belongs to: any string of 1 to
  128 Unicode code points, the same in every entry of the ledger. A UUID is
  **RECOMMENDED**.
- `sequence` counts from 0. `parentHash` is the `hash` of the previous
  record, or 64 zeros for the first.
- `timestamp` is UTC in exactly the form `YYYY-MM-DDTHH:MM:SS.sssZ` (24
  characters), so that comparing the strings compares the times. It is the
  signer's claim about the time (§14.3). A writer **MUST NOT** use a
  timestamp earlier than its parent's.
- `kind` is one of `ACTION`, `HANDOFF`, `ACCEPT`, `RETURN`, `APPROVAL`,
  `REVIEW`, `ROLLBACK`, `HEAD`.

### 3.3 Actor and lineage

```
Actor = {
  "id":         <string>,
  "type":       "agent" | "human" | "service",
  "kid":        <string>,
  "onBehalfOf": <string> (optional)
}
```

`id` names the actor and is opaque to MAP. `kid` names the key that signs
the entry (§6, §7). `onBehalfOf` names the person or organization the actor
acts for; it is the signer's claim.

`lineage` is the chain of actor ids from the root of the workstream down to
this actor. Its last element **MUST** equal `actor.id`. §9.3 says what the
rest must be.

### 3.4 Intent

```
Intent = {
  "goal":         <string> (optional),
  "taskRef":      <digest> (optional),
  "grantRef":     <digest> (optional),
  "inputDigests": [<digest>, …] (optional)
}
```

Intent is the "why" of an entry, limited to what can be attested:

- `taskRef` — the hash of the `HANDOFF` entry that defines the task this
  entry belongs to. The task's scope is the authority the entry acts under.
  Absent when the entry belongs to no handed-off task.
- `grantRef` — the hash of an entry that authorizes this one where the
  task's scope alone does not. In v0.2 that is an `APPROVAL` (§9.4).
- `inputDigests` — digests of what the actor was shown when it decided: a
  prompt, a document, a retrieved record.
- `goal` — the actor's own statement of what the entry is for. It is
  carried as a claim. It is not evidence, and a verifier checks nothing
  about it.

### 3.5 Ref

Any entry hash cited in an entry — in `intent` or in `body` — names either an
earlier entry of the same ledger or an entry of another ledger. For each one
in another ledger, `refs` **MUST** hold a row saying where it lives:

```
Ref = {
  "ledger":    <string>,
  "entryHash": <digest>,
  "head":      <digest> (optional)
}
```

`head`, when present, is the hash of the newest record of that ledger the
citing actor had seen: the cited entry itself, or a record after it. It
makes the citing ledger a witness to the other ledger's history up to that
point (§14.2). An entry that names a record of another ledger, as
`entryHash` or as `head`, **SHOULD** carry a copy of it in `cited` (§3.7):
the copy is what lets a verifier say which ledger changed (§9.2).

An entry can only cite a hash that already existed when the entry was
signed. **A citation is therefore proof of order**: the cited entry came
first, whatever either timestamp says.

### 3.6 Citation fields

These members hold entry hashes. They are the only ones that do:

| Member | Cites | Where the cited entry may be |
|---|---|---|
| `intent.taskRef` | a `HANDOFF` | any ledger |
| `intent.grantRef` | an `APPROVAL` | the same ledger, earlier |
| `body.accepts` (`ACCEPT`) | a `HANDOFF` or a `RETURN` | any ledger |
| `body.handoff` (`RETURN`) | a `HANDOFF` | any ledger |
| `body.subject` (`APPROVAL`) | a held `ACTION` | the same ledger, earlier |
| `body.corrects` (`ACTION`) | an `ACTION` | the same ledger, earlier |
| `body.target`, `body.reversed[].entry`, `body.failed.entry` (`ROLLBACK`) | entries being reversed | the same ledger, earlier |
| `body.toHash` (`REVIEW`) | the last entry reviewed | the same ledger, earlier |

A `refs` row need not answer to any of these. A row on its own is the
signer's statement that it saw that entry, and that head, in that ledger.

### 3.7 Content

`content` carries values the entry commits to by digest, and copies of
records it cites:

```
Content = {
  "values": { <digest>: <any JSON value>, … } (optional),
  "cited":  [<Record>, …] (optional)
}
```

`values` is a lookup from a digest to the value it is the digest of. To
show an action's input, its output, a state snapshot, a task or a result,
put the value in `values` under its digest; whoever reads the entry finds it
there. A value that is not shown is simply not in the map. Every key
**MUST** be the digest of its value (§8, check 7), and `values` **SHOULD**
hold only values the entry commits to.

`cited` carries copies of records of other ledgers that the entry cites or
records as a head. A copy is the record without its `content`. It is checked
on its own (shape, hash and signature) and lets one party prove what another
signed without that party's ledger (§9.2).

---

## 4. Kinds

Each kind fixes the shape of `body`. A member written `<digest>` commits to
a value that may travel in `content.values` (§3.7), unless §3.6 lists it as
an entry hash.

### 4.1 ACTION — an actor called a tool

```
{
  "tool":        <string>,
  "input":       <digest>,
  "outcome":     "executed" | "failed" | "held",
  "output":      <digest> (optional),
  "stateBefore": <digest>,
  "stateAfter":  <digest>,
  "reversal":    { "strategy": "COMPENSATE" | "RESTORE" | "ESCALATE",
                   "captured": <digest> (optional) } (optional),
  "critic":      { "verdict": "PASS" | "CORRECTED" | "FLAGGED",
                   "reason":  <string>,
                   "model":   <string> (optional),
                   "correction": { "tool": <string>, "input": <digest> } (optional)
                 } (optional),
  "corrects":    <digest> (optional)
}
```

- `outcome` is `executed` when the tool ran and returned, `failed` when it
  ran and threw, and `held` when it did not run because it needs approval
  first (§9.4). A held action has no `output`, and its `stateAfter` equals
  its `stateBefore`.
- `output` is present exactly when the tool produced a JSON value, `null`
  included.
- `corrects` is the hash of the earlier `ACTION` in the same ledger that
  this one corrects on the critic's instruction.

### 4.2 HANDOFF — an actor passes a task to another

```
{
  "to":       { "id": <actor id>, "kid": <string> (optional) },
  "task":     <digest>,
  "scope":    [<string>, …],
  "approval": [<string>, …] (optional),
  "expires":  <timestamp> (optional)
}
```

- `task` is the digest of the request: whatever the recipient is being asked
  to do.
- `scope` is the set of `tool` names the recipient may record `ACTION`
  entries for under this handoff, and the most it may pass on. It is a set:
  it **MUST NOT** hold a name twice, and the order of its names carries no
  meaning.
- `approval` is the subset of `scope` that needs a human `APPROVAL` before
  it runs (§9.4).
- `expires`, when present, is the time after which the recipient may no
  longer take the task up or act under it (§9.1, rule 5).

A `HANDOFF` with no `intent.taskRef` is a **root**: its authority rests on
its signer and nothing else. A verifier reports every root and who signed it
(§11); whether that signer was entitled to start the workstream is a
question for whoever reads the result.

### 4.3 ACCEPT — an actor takes what it was handed

```
{ "accepts": <digest>, "as": "task" | "result" }
```

- `as: "task"` — `accepts` is the hash of a `HANDOFF` addressed to this
  actor. It is taking the task. The entry's `intent.taskRef` **MUST** equal
  `accepts`: accepting a task is the first entry that belongs to it.
- `as: "result"` — `accepts` is the hash of a `RETURN` for a `HANDOFF` this
  actor made. It is taking delivery. The entry's `intent.taskRef` and
  `lineage` **MUST** equal those of that `HANDOFF`: taking delivery belongs
  to the task the actor was working on when it delegated.

### 4.4 RETURN — the recipient hands the task back

```
{
  "handoff": <digest>,
  "status":  "completed" | "failed" | "declined",
  "result":  <digest> (optional)
}
```

`handoff` is the hash of the `HANDOFF` being answered, and the entry's
`intent.taskRef` **MUST** equal it. `declined` answers a handoff that was
never accepted.

### 4.5 APPROVAL — a human decides before the fact

```
{ "subject": <digest>, "decision": "approved" | "rejected", "note": <string> (optional) }
```

`subject` is the hash of the entry being decided on: in v0.2, a held
`ACTION` earlier in the same ledger. `actor.type` **MUST** be `"human"`.

### 4.6 REVIEW — a human looks after the fact

```
{
  "from":    <integer ≥ 0>,
  "to":      <integer ≥ from>,
  "toHash":  <digest>,
  "verdict": "accepted" | "disputed",
  "note":    <string> (optional)
}
```

The reviewer attests to having looked at entries `from` through `to` of the
ledger the review is written to. `toHash` is the hash of entry `to`, which
fixes the whole range. `actor.type` **MUST** be `"human"`.

This is the record of a human **on** the loop: nobody was asked before the
actions ran, and someone with the power to object looked afterwards.

### 4.7 ROLLBACK — reversals that ran

```
{
  "target":     <digest>,
  "reversed":   [ { "entry": <digest>, "strategy": "RESTORE" | "COMPENSATE",
                    "result": <digest> (optional) }, … ],
  "failed":     { "entry": <digest>, "reason": <string> } (optional),
  "stateAfter": <digest>
}
```

`target` is the hash of the oldest entry the rollback set out to reverse.
`reversed` lists, newest first, each entry whose reverser ran and returned.
`failed` names the entry whose reverser failed, and with it the rollback
stopped.

*Change from v0.1:* a rollback that fails part-way is recorded. The
reversers that ran changed the world, and the ledger should say so.

### 4.8 HEAD — a checkpoint

```
{ "final": true (optional) }
```

A `HEAD` records nothing but its own position. Its `refs` may witness the
heads of other ledgers. With `final: true` it closes the ledger: no record
may follow it.

---

## 5. Canonicalization and digests

Canonical JSON is RFC 8785, exactly as in v0.1 §5 with its errata: the
number domain of §5.3, and `null` as a value in §5.1.1. The v0.1 vectors in
`spec/vectors/v0.1/canonicalization.json` apply unchanged.

```
digest(value) = lowercase-hex( SHA-256( JCS(value) ) )
```

Every digest in this specification is computed this way. The hash function
is fixed: a different one is a new version of this specification.

Some values a JSON reader returns have **no canonical form**, and so no
digest:

- a number that is not a finite double, which is what a reader makes of
  `1e400` or of an integer of several hundred digits (§12.1);
- a string, or a member name, that holds half of a surrogate pair;
- a value in which arrays and objects nest more than 64 levels deep. RFC 8785
  sets no such limit. MAP does, so that no value a verifier is handed can
  exhaust it, and so that every verifier stops at the same place.

An entry with no canonical form fails the shape check (§8). A carried value
with none fails the content check.

---

## 6. Hash and signature

```
record.hash = digest(record.entry)
```

The signature is a JSON Web Signature (RFC 7515) in the compact
serialization with detached content (RFC 7515, Appendix F), over the same
bytes:

```
header    = { "alg": "Ed25519", "kid": <entry.actor.kid> }
signing   = BASE64URL(UTF8(header)) || "." || BASE64URL(JCS(entry))
signature = Ed25519-sign(private key, ASCII(signing))
record.sig = BASE64URL(UTF8(header)) || ".." || BASE64URL(signature)
```

- The algorithm is Ed25519 (RFC 8032). A writer **MUST** use the `alg` value
  `Ed25519` (RFC 9864). A verifier **MUST** also accept `EdDSA` (RFC 8037)
  when the key's curve is Ed25519, and **MUST** reject every other value.
- `BASE64URL` is base64url without padding (RFC 7515 §2). A verifier
  **MUST** reject a `sig`, and a key, that is not in exactly that form:
  padded, holding a character outside the alphabet, or with a bit set that
  its last character does not use (RFC 4648 §3.5). A signature then has one
  spelling, and so has a key.
- The header **MUST** be the canonical JSON (§5) of an object with exactly
  two members: `alg`, and `kid` equal to `entry.actor.kid`. A verifier
  **MUST** reject every other header: one with another member, with its
  members in another order, with white space, or naming another `kid`. It
  decides this by comparing text, `BASE64URL(UTF8(header))` against the two
  strings the rule allows, and parses nothing. A verifier that parsed the
  header would be one more JSON reader, and JSON readers differ (§12.1): a
  header that one of them read and another refused would be a signature
  that verifies in one place and fails in another.

Ed25519 signatures are deterministic, so the same key and the same entry
always give the same `sig`. Fixtures are reproducible byte for byte.

---

## 7. Keys

MAP does not issue keys and does not say how they are distributed. A
verifier is given a **key set**:

```
{
  "keys": [
    { "kid":   <string>,
      "actor": { "id": <string>, "type": "agent" | "human" | "service" },
      "jwk":   { "kty": "OKP", "crv": "Ed25519", "x": <base64url> } },
    …
  ]
}
```

Each row says: this key speaks for this actor. The key set is the
verifier's trust decision and comes from outside the ledger: an agent's
key from its A2A Agent Card, a human's from the device or directory that
holds it.

- `kid` **SHOULD** be the JWK thumbprint of the key (RFC 7638), so that a
  key id cannot be claimed by a different key.
- `x` **MUST** be the canonical encoding (RFC 8032 §5.1.2) of a point of the
  curve's prime-order subgroup, other than the neutral element. A verifier
  **MUST** check this itself and **MUST** fail every signature made under
  any other 32 bytes. A cryptographic library will not do it: under a point
  of small order, the signature whose `R` is the neutral element and whose
  `S` is zero satisfies the verification equation for every message, and
  common libraries accept it. A key set that held such a key would let
  anyone sign as that actor, and let that actor deny anything. Every key an
  honest generator makes passes this rule.
- An export **MAY** embed a key set (§12). Embedded keys are the exporter's
  claim. A verifier **MUST NOT** treat them as trusted unless it is told to,
  and **MUST** say in its result which keys it trusted and why.

---

## 8. Verifying a ledger

Given the records of one ledger and a key set, a verifier applies these
checks to each record, in order of `sequence`. A check that fails makes the
ledger **broken** at that record. A check that cannot be run is added to the
**unchecked** list (§11).

1. **Shape.** The record and the entry have exactly the members §3 and §4
   allow for the entry's `kind`. `v` is `"0.2"`.
2. **Ledger id.** `entry.ledger` equals the `ledger` of the export (§12).
3. **Sequence.** `entry.sequence` equals the record's index.
4. **Chain.** `entry.parentHash` is 64 zeros for record 0 and the previous
   record's `hash` otherwise.
5. **Hash.** `record.hash` equals `digest(record.entry)`.
6. **Signature.** `record.sig` verifies over `JCS(entry)` (§6) with the key
   whose `kid` is `entry.actor.kid`, and the key set binds that key to an
   actor whose `id` and `type` equal the entry's. If the key set has no such
   `kid`, the signature is **unchecked**, not broken.
7. **Content.** Each key of `content.values` is the digest of its value.
   Each record in `content.cited` passes checks 1, 5 and 6 on its own.
8. **Time.** `entry.timestamp` is not earlier than the previous record's.
9. **Citations.** Every entry hash in a citation field (§3.6) is either the
   `hash` of an earlier record of this ledger or has a row in `refs`. Where
   §3.6 says "the same ledger, earlier", it is the former.
10. **Closure.** No record follows a `HEAD` with `final: true`.
11. **Lineage.** `lineage` is not empty and its last element is `actor.id`.

Checks 3 to 5 and 9 together are what make an inserted or reordered entry
detectable: an entry cannot cite what did not yet exist, and nothing can be
placed before it afterwards without re-signing every later entry.

---

## 9. Verifying a workstream

Given several ledgers and a key set, a verifier first verifies each ledger
(§8), then applies the rules below. Where a rule needs an entry of a ledger
the verifier was not given, and no copy of it travels in a `cited` member,
the rule is **unchecked** for that entry.

### 9.1 Handoffs are committed on both sides

For a `HANDOFF` *h* signed by actor *A* and addressed to actor *B*:

1. An `ACCEPT` with `as: "task"` and `accepts` = *h* **MUST** be signed by
   an actor whose `id` is *h*'s `to.id`, and whose `kid` is *h*'s `to.kid`
   when that is given. There is at most one for a given *h*, in one ledger:
   a task is taken up once, and the work under it is recorded in one place.
   Where two ledgers each hold one, both are broken: nothing orders two
   ledgers, so nothing says which came first.
2. A `RETURN` with `handoff` = *h* **MUST** be signed by that same actor. It
   **MUST** come after that actor's `ACCEPT` of *h* in the same ledger,
   unless its `status` is `declined`, in which case there **MUST NOT** be an
   `ACCEPT` of *h* at all: not before it, not after it, and not in another
   ledger. Where one ledger declines *h* and another accepts it, both are
   broken. A ledger holds at most one `RETURN` for a given *h*.
3. An `ACCEPT` with `as: "result"` and `accepts` = *r* **MUST** be signed by
   the actor that signed the `HANDOFF` that *r* answers, in the ledger that
   holds that `HANDOFF`.
4. Every entry with `intent.taskRef` = *h* **MUST** be signed by *h*'s
   recipient. Apart from the `ACCEPT` and the `RETURN` themselves, each
   **MUST** come after that actor's `ACCEPT` of *h* and before its `RETURN`
   for *h*.
5. If *h* has `expires`, an entry with `intent.taskRef` = *h* **MUST NOT**
   carry a later `timestamp`, unless it is the `RETURN`: an expired task can
   still be handed back. This compares two claims (§14.3). It catches an
   actor that says it acted late; it does not catch one that lies about
   when it acted.

The state of a handoff is derived:

| Records found | State |
|---|---|
| *h* only | offered |
| *h*, and a `RETURN` with `declined` | declined |
| *h*, `ACCEPT` | accepted |
| *h*, `ACCEPT`, `RETURN` | returned |
| *h*, `ACCEPT`, `RETURN`, and *A*'s `ACCEPT` of the result | closed |

### 9.2 A cited entry must exist

Every `refs` row is checked, whether a citation field answers to it or not.
A row of an entry in ledger *M* says that the record *x* (its `entryHash`),
and the record *h* (its `head`, when present), are in ledger *L*. If the
verifier has ledger *L*:

- *x* and *h* are in *L*, with *h* at or after *x*: the row holds. If *h*
  comes before *x*, **ledger *M* is broken**: it claims to have seen an
  entry beyond the head it recorded.
- A record the row names is not in *L*, and some supplied ledger carries a
  copy of it in `cited` that verifies, names *L* as its ledger, and is
  signed by an actor other than the one citing it: **ledger *L* is broken**.
  An actor signed a record for *L* that *L* does not hold. This is how a
  denied handoff shows, and how a ledger rewritten after someone else saw
  it shows.
- A record the row names is not in *L*, and there is no such copy:
  **ledger *M* is broken**. It cites a record nobody can produce. This is
  how a forged handoff shows.

The rule is one of burden: whoever cites carries the proof. An actor that
keeps the copy can show which ledger changed. One that does not has only
its own word, and its own word is what is in question.

If the verifier does not have ledger *L*, a `cited` copy that verifies and
names *L* as its ledger is enough for the rules of §9.1 and §9.3 to run on
that entry. The result lists ledger *L* as not supplied and is
**inconclusive** at best (§11): whether *L* still holds the record, and what
authority stood behind it there, were not checked. A copy that names a
different ledger contradicts the row, and **ledger *M* is broken**: the copy
is signed and the row is only *M*'s word.

### 9.3 Lineage only extends; scope only narrows

For an entry *e* with `intent.taskRef` = *h*:

- `e.lineage` **MUST** equal `h.lineage` followed by `e.actor.id`.
- If *e* is an `ACTION`, `e.body.tool` **MUST** be in `h.body.scope`.
- If *e* is a `HANDOFF`, `e.body.scope` **MUST** be a subset of
  `h.body.scope`, and every member of `h.body.approval` that is in
  `e.body.scope` **MUST** be in `e.body.approval`. If *h* has `expires`,
  *e* **MUST** have an `expires` that is not later.

For an entry with no `intent.taskRef`, `lineage` **MUST** be exactly
`[actor.id]`.

An `ACTION` with no `intent.taskRef` claims no task. No scope applies to it,
and nothing stands behind it but its signer. That is not a failure: an
actor may have work of its own. But an actor that holds a task could step
outside the task's scope simply by leaving the task out, so a verifier
lists every such action that ran (§11), and whoever reads the result
decides whether that signer was entitled to act alone.

### 9.4 A human decision is a signed entry

- An `APPROVAL` or a `REVIEW` **MUST** be signed by a key the key set binds
  to an actor of type `human`. If the key is not in the key set, the
  decision is **unchecked**: it counts for nothing until someone vouches for
  the key.
- An `ACTION` whose `outcome` is not `held` needs approval when its
  `reversal.strategy` is `ESCALATE`, or when its `tool` is in the `approval`
  list of the handoff its `taskRef` names. Such an action **MUST** carry an
  `intent.grantRef` naming an `APPROVAL` earlier in the same ledger whose
  `decision` is `approved` and whose `subject` is a held `ACTION` by the
  same actor with the same `tool`, the same `input` digest and the same
  `intent.taskRef`.
- An `APPROVAL` **MUST NOT** be named by more than one such action. An
  approval is spent once.

A verifier also reports **review coverage**: every `ACTION` that no `REVIEW`
range includes is listed as unreviewed. An unreviewed action is not a
failure. It is a fact the reader should have.

---

## 10. Derived state

Because nothing is rewritten, what v0.1 stored as fields is computed:

| Question | Answer |
|---|---|
| Was this action reversed? | A later `ROLLBACK` lists it in `reversed` |
| Is this action waiting for approval? | Its `outcome` is `held` and no `APPROVAL` names it |
| Was it approved or rejected? | The `decision` of the `APPROVAL` that names it |
| Has anyone looked at it? | A `REVIEW` range includes it |
| Where is this handoff? | The table in §9.1 |
| What can still be undone? | Executed actions with a `RESTORE` or `COMPENSATE` reversal that no `ROLLBACK` lists |

---

## 11. Results

A verifier returns one of three results, for each ledger and for the
workstream as a whole:

- **verified** — every check that applies was run, and all passed.
- **broken** — at least one check failed. The result names the ledger, the
  record and the check.
- **inconclusive** — nothing failed, and at least one check could not be
  run. The result lists each one and why: a key that is not in the key set,
  a cited ledger that was not supplied.

A verifier **MUST NOT** report `verified` when its unchecked list is not
empty, and **MUST NOT** fold `inconclusive` into either of the other two.

Each failure and each unchecked check is a **finding**: a ledger, a check
(by the names of §8 and §9) and, unless it is about the ledger as a whole,
a sequence. The sequence is the record the finding is about, or the place
where the ledger should hold a record and does not. A result holds at most
one finding for a given ledger, sequence and check; where several things
are wrong under one check, its message says each. Two verifiers agree when
they report the same findings. Messages are for people and are not compared.

The result also carries, as information and not as failures: the roots and
who signed them, the keys that were trusted and on what basis, the state of
each handoff, the actions that are unreviewed, the actions that ran under no
task (§9.3), and whether each ledger is closed.

---

## 12. Export envelope

```
{
  "protocol": "map",
  "version":  "0.2.0",
  "ledger":   <string>,
  "records":  [<Record>, …],
  "keys":     [ … ] (optional — §7)
}
```

`version` names the specification the ledger was written under. One file
holds one ledger: `ledger` **MUST** equal the `ledger` of every entry in
`records`, and a verifier reports a record that says otherwise (§8). A
workstream is a set of files. A verifier ignores members of the envelope
that this section does not name.

### 12.1 Reading a file

A signature covers the canonical form of an entry, not the bytes of the file
the entry travels in. Two verifiers can agree about a file only if they first
read the same value out of it, and JSON readers differ at the edges. So
every reader of an export, and of a key set, follows these rules.

1. The file is JSON text (RFC 8259) in UTF-8, with no byte order mark. A
   reader **MUST** refuse a file that is not: bytes that are not UTF-8, a
   byte order mark, `NaN` or `Infinity`, a comment, a trailing comma, a
   control character inside a string, anything after the one value.
2. A reader **MUST** refuse a file in which arrays and objects nest more
   than 128 levels deep. Readers give up at depths of their own, from a
   thousand levels to millions; this is a depth every reader reaches, and no
   export that follows this specification comes near it.
3. A number is read as an IEEE 754 double (RFC 8785 §3.2.2.3 depends on it).
   `1.0`, `1e0` and `1` are one number. Digits that no double holds exactly
   are read as the nearest double. A number too large for a double is read,
   and has no canonical form (§5).
4. Where an object gives two members the same name, the last one is the
   member. A writer **MUST NOT** produce such an object.
5. An escape is the character it names. A string that holds half of a
   surrogate pair is read, and has no canonical form (§5).

A file that is refused is **unreadable**. That is not one of the three
results of §11: a tool reports that it could not read the file, and reports
no result for the workstream the file belongs to.

`spec/vectors/v0.2/reading.json` holds files for each rule, with what a
reader makes of each.

---

## 13. Compatibility with v0.1

- A v0.2 implementation **MUST** verify a v0.1 export (`"version": "0.1.x"`,
  with `entries`) by the rules of v0.1 §7, and **MUST** say in its result
  that those rules cover the chain only.
- A v0.1 ledger cannot be converted into a v0.2 ledger: nothing in it was
  signed at the time, and signing it now would attest to something else.
- v0.2 keeps v0.1's canonicalization, its digests, and its three reversal
  strategies.

---

## 14. What v0.2 proves, and what it does not

### 14.1 A signature proves who signed

A valid signature shows that the holder of a key attested to an entry. It
does not show that the entry is true, that the tool did what the entry says,
or that the ledger holds everything the actor did. An actor that records
nothing leaves no record.

### 14.2 A key holder can rewrite what nobody else has seen

An actor that holds both a ledger and its key can rewrite the ledger and
re-sign it. Three things limit that, and each is only as strong as the
independence of the other party:

- **Entries signed by someone else.** In a ledger with more than one signer,
  no single key holder can rewrite anything before another actor's entry.
- **Citations from other ledgers.** Once another ledger cites an entry, or
  records a `head`, a rewrite of the history before that point contradicts a
  record held elsewhere (§9.2).
- **Carried copies.** A `cited` copy of a signed record proves it existed,
  whatever its ledger says now.

The tail of a ledger, after the last entry anyone else has witnessed, is
protected by nothing. Entries can be dropped from it and the ledger still
verifies. A `HEAD` with `final: true` lets a reader tell a closed ledger
from one that merely stops.

### 14.3 Timestamps are claims

Order is established by the chain and by citations (§3.5), never by
timestamps. Check 8 catches a timestamp that runs backwards. It does not
catch a clock that is wrong.

### 14.4 A digest of a small value can be guessed

A digest hides its value only if the value is hard to guess. A salary, a
yes or no, a short account number: anyone holding the digest can try the
candidates. v0.2 digests are not salted. Until they are (§15, question 1),
do not treat a withheld value as confidential if it comes from a small set.

### 14.5 Scope is checked against names

§9.3 checks that a tool's name is in the scope it was handed. It does not
check what the tool does. An actor that records an action under another
tool's name has signed a false statement, which is evidence against it and
nothing more.

### 14.6 Keys

Rotation, expiry and revocation are not in v0.2. A key set is a snapshot,
and a verifier that is handed a compromised key has no way to know.

### 14.7 The signature check is the platform's

MAP decides which header a signature may have (§6) and which 32 bytes are a
key (§7). The check of the signature itself is the Ed25519 of the platform
a verifier runs on. Implementations of Ed25519 are known to differ on
signatures whose `R` is not a point of prime order, and only the holder of
the key can make one. Such a signer could produce a record that one
verifier accepts and another refuses. v0.2 does not pin that (§15,
question 10).

### 14.8 A break names a ledger, not a culprit

§9.2 reports a ledger as broken when someone else holds a signed record
that belongs to it and that it does not hold. Two things can make that so:
whoever keeps the ledger dropped the record, or whoever signed the record
never gave it to them. Where one actor both signs and keeps the ledger,
those are the same party and the finding is theirs. Where a ledger holds
entries signed by others, such as a person's approval in an agent's ledger,
the finding says that the ledger and the signed record disagree. It does not
say which party caused it, and two actors who sign together can make a
third one's ledger look incomplete. v0.2 does not name who keeps a ledger
(§15, question 8).

---

## 15. Open questions

1. **Salted digests.** Should each committed value carry a random salt that
   travels with the content, so that a withheld value cannot be guessed?
   State digests would stay unsalted, so that two states can be compared.
   *Leaning yes, before 0.2.0 is frozen.*
2. **Algorithm name.** `Ed25519` is the current registration and `EdDSA` is
   deprecated, but older JOSE libraries know only `EdDSA`. This draft writes
   the first and accepts both.
3. **Scope language.** A scope here is a set of tool names. Limits ("up to
   $5,000"), resources and time windows need more. Left out until a real
   workstream needs one.
4. **Who may approve.** §9.4 requires a human key. It does not say which
   human. Binding an approval to a role or a named approver needs the key
   set to carry roles.
5. **Approvals across ledgers.** An `APPROVAL` must sit in the same ledger
   as the action it allows. A human who approves from their own ledger would
   need a cross-ledger rule like §9.1.
6. **Key validity over time.** A key set row could carry the window in which
   the key was valid, checked against the chain's order.
7. **Reviews of other ledgers.** A `REVIEW` covers the ledger it is written
   to. A reviewer with their own ledger cannot yet review someone else's.
8. **Who keeps a ledger.** An entry names its signer. Nothing names the
   party that holds the ledger and decides what is appended to it. Binding a
   ledger to a keeper's key, with the keeper countersigning what others
   append, would let §9.2 say who dropped a record (§14.8).
9. **Acting outside a task.** An action that claims no task is listed, not
   failed (§9.3). A verifier could instead be told which actors may act on
   their own authority, and fail the rest.
10. **Which Ed25519.** §7 fixes the key. Fixing the signature as well (RFC
    8032's equation without the cofactor, `R` in canonical form and compared
    as bytes, `S` below the group order) would mean that verifiers on
    different platforms cannot disagree about a signature at all (§14.7). It
    needs either a library that promises those rules or the arithmetic
    written out in each implementation.

---

## Appendix A — Where this meets A2A (informative)

MAP says what a record must hold and how to check it. It does not say how
two agents exchange records, and it does not extend A2A.

- **Keys.** A2A signs Agent Cards with JWS over RFC 8785 canonical JSON, the
  same canonicalization MAP uses. An agent's key set row can be built from
  the key that signs its card.
- **Carrying records.** A `HANDOFF` record can travel with the message that
  hands the task over, and the `ACCEPT` and `RETURN` records with the
  replies. Where in a message they go is a binding, and is not specified
  here.
- **What A2A leaves open.** A2A defines the exchange. It does not define a
  record of what each side did with it, or of the human decision behind it.
  That record is what this specification is for.

## Appendix B — Fixtures

[`spec/fixtures/v0.2/`](fixtures/v0.2/) holds a workstream of three ledgers:
a person hands a headcount change to an HR agent, which hands the budget
side to a finance agent, which holds the transfer for a person's approval
and hands the pay change to a payroll agent. Two people review afterwards.

`cases.json` names six cases and what a verifier must report for each: the
clean workstream; a forged handoff, a denied handoff and a backdated review,
each broken in the ledger whose actor did it; and two that are inconclusive,
one with no key set and one with a ledger left out.

The keys are derived from published labels, the clock is fixed, and Ed25519
signatures are deterministic, so every byte of the fixtures can be
reproduced. The README there says how.
