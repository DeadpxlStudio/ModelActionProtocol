# MAP Roadmap

_Last updated 2026-12-19._

## Where v0.1 stands

Shipped and tested in both reference implementations (TypeScript `@model-action-protocol/core`, Python `model-action-protocol`):

- An append-only SHA-256 hash chain over RFC 8785 canonical JSON, and chain verification
- Critic verdicts (PASS / CORRECTED / FLAGGED): rule-based, LLM-backed and tiered
- Rollback as a logged entry: reversers run newest first, and a reverser that fails leaves the ledger untouched
- Persistent stores: SQLite and PostgreSQL, in both languages. The PostgreSQL stores' tests need a database and do not run in CI
- LearningEngine: correction patterns, proposed rules, fine-tuning and agent-memory exports
- A `map verify` CLI and a web verifier at verify.modelactionprotocol.org
- Cross-language conformance held by three checks: frozen fixtures, shared canonicalization vectors, and a differential test in CI where each implementation verifies random ledgers the other wrote

### Known limits of v0.1

These are properties of the v0.1 design, not bugs. Most of them are what v0.2 is for.

- **Nothing is signed.** A valid chain proves the entries are consistent with each other. It does not prove who wrote them. Whoever holds the ledger can rewrite it and recompute every hash, and dropping the newest entries leaves a valid shorter chain (spec §10.2).
- **Who, when and who-approved are outside the hash.** `agentId`, `parentEntryId`, `lineage`, `timestamp`, `approval` and `status` can be changed without breaking the chain (spec §6.2).
- **The agent's goal is not recorded.** The TypeScript critic is shown it; entries do not carry it in either implementation.
- **No approval workflow.** The TypeScript executor stops an ESCALATE tool before it runs and logs a pending entry. Neither implementation has a call that approves or rejects.
- **Multi-agent types are carried, not enforced.** `AgentIdentity`, `AuthorizationGrant` and `AgentLifecycle` are shapes; nothing issues or checks them.
- **Python records, TypeScript executes.** Python's `Map` logs actions you ran; it has no executor. So in Python `@escalate` does not gate a call, `@restore` does not capture for you, and `@compensate` tools cannot be rolled back. See `python/README.md`.
- **A rollback whose reverser fails leaves no record.** The ledger is unchanged, by design. In TypeScript, which reversers ran is in the error (`error.reversed`), not the ledger; `rollbackTo` takes that list back as `skip`, and the list carries over from attempt to attempt, so a retry does not reverse anything twice. A reverser that threw may still have taken effect: MAP cannot tell, that entry is not in the list, and whoever retries has to check. Python's `ReversalFailed` names only the tool that failed; Python has no `skip`, and finds an entry it cannot reverse only when it reaches it. (If the store fails while a rollback whose reversers all ran is being recorded, that attempt's ROLLBACK entry can stay in the ledger; the retry writes its own and marks the first.) v0.2 records a rollback as an entry that lists what was reversed and what failed.
- **A completed rollback marks every entry in its range**, reversed or not: a plain tool's entry, an ESCALATE entry that never ran, a call that threw, an entry you passed as `skip`. ROLLED_BACK says the entry is behind a rollback, not that a reverser ran for it.
- **Rollback trusts the ledger it is given.** Reversers receive copies of the stored `capturedState`, `input` and `output` without the chain being checked first, in both implementations. Verify a ledger loaded from storage before rolling it back.
- **A store that fails is the way left to run a tool and get no entry.** In TypeScript, if the store refuses the write after the tool has run, `execute()` throws and the action is not in the ledger. If the store never answers, `execute()` never settles, and because ledger writes take turns no later write on that ledger completes either: a caller that gives up waiting and goes on runs tools that are not recorded, and a rollback waits behind them. Give the store's client a timeout. And if a store writes an entry, loses the reply, and then cannot be asked whether it holds it, memory drops an entry the store has. Until the ledger is loaded again, the next call's tool runs and its write lands on the stored entry's sequence number: a store that keeps those unique (both bundled adapters do) refuses it, and one that does not takes a second entry under one number, a chain that no longer verifies.
- **The critic reviews calls that returned, and nothing else.** A correction MAP applies on the critic's word is a tool call the critic is not asked about: MAP records it as PASS, "Auto-correction applied". A refused call, a tool that threw and a held ESCALATE call are flagged by MAP itself.
- **A call that names an unregistered tool throws.** So does a call before `connectState()`. Neither leaves an entry, and inside `run()` the error ends the run. (A critic's correction that names an unregistered tool is recorded, FLAGGED.)
- **An LLM critic is a model reading text someone else may have written.** Both critics escape the action's data and accept only a reply that is one JSON object, which narrows prompt injection and does not end it. A critic's PASS is not an approval; ESCALATE is the gate for what cannot be undone.
- **`verify` checks the chain, not the snapshots.** An export's `snapshots` are not compared with its state hashes by the CLI or the web verifier.
- **Tool calls are not serialized.** TypeScript runs one rollback of a ledger at a time and refuses a second, and its ledger writes take turns. Calls are another matter: do not call `execute()` concurrently on one MAP, or while it is rolling back, without your own lock. Overlapping calls are recorded in the order their critics answer, which need not be the order the tools ran in, and a rollback reverses in the order of the record. An action that runs during a rollback is not part of it and stays active, while the connected state is still set back to before the target. A reverser that never settles holds the rollback lock for good. `Ledger.rollbackTo`, called directly, marks entries without running a reverser and does not take that lock: called while a `MAP.rollbackTo` of the same ledger is running, it records the rollback first, and the other then throws in phase `"record"` with its reversers already run.
- **Records are JSON, and new ones nest no deeper than 64 levels (TypeScript).** The ledger records JSON copies: a `Date` becomes a string, a `Map` an empty object, and `restore()` and `compensate()` get that form back. In the connected state a number that is not finite is recorded as `null`, with no flag, and a rollback sets it back as `null`. A value nested deeper than 64 levels is refused or recorded as a note (see the CHANGELOG); the one deeper value this implementation writes is the state a rollback copies out of a ledger that already holds it. Python sets no bound on what it writes, and neither verifier has one: an entry nested deeply enough makes `verifyChain` throw where its stack ends, and `LedgerExport.model_validate_json` stops at about 196 levels.
- **Entries are not frozen.** `getLedger()` and events hand out the ledger's own entries (Python: `get_entries()`). Changing one changes the ledger, and `verify` then reports it. In Python the critic is handed the `Action` you passed in, so what it changes in place is what is recorded.
- **Python's ledger does not have the TypeScript ledger's handling of a store that fails.** It numbers an entry by the count of entries, so a ledger loaded with a gap in its sequence gives the next entry a number already in use; `clear()` empties memory before the store; after a failed write it does not ask the store whether the entry landed; `Ledger.rollback_to` rolls back a target that is already rolled back; and the name `ROLLBACK` is not reserved, so a reverser registered under it is called for the ledger's own rollback entries. An action holding a value `copy.deepcopy` cannot take raises out of `Map.execute` and is not recorded.
- **`autoCorrect` defaults to `true`.** Consider `false` in production until your critic rules have earned it: the correction is then recorded and not applied, and the run halts for a person.
- **The TypeScript reader is looser than the spec.** It loads an entry whose `cost` holds a count that is not a whole number of 0 or more, or whose `correction` or `cost` has a member the spec does not name. 0.2.0 could write both, and `Ledger.append`, called directly, still can; the executor no longer does. Python refuses to load such an entry.
- **Input outside RFC 8785's domain is not handled alike.** TypeScript hashes a string holding a lone surrogate and rounds an integer no double holds; Python refuses both. `spec/vectors/README.md` lists the cases. Keep such values out of what you record.
- **Python's Anthropic integration records what succeeded.** `wrap_tool_call` runs the tool and then records it. A tool that raises is returned to the model as an error and is not recorded, and an output the ledger cannot hash raises after the tool has run.
- **The CLI is not on npm.** Run it from a clone.

## v0.2 — a record more than one party can trust

**A working draft is written: [`spec/SPEC-v0.2-draft.md`](spec/SPEC-v0.2-draft.md), with fixtures in `spec/fixtures/v0.2/`. Nothing in it is frozen.** A change to the hash payload is a minor version (spec §9); verifiers keep reading v0.1.

In the draft, with code in both languages:

- **Signed entries.** Each entry signed by the key of whoever wrote it, so a ledger can be checked by someone who does not trust its holder.
- **Identity, time and intent inside the hash.** The actor, its lineage, the timestamp, and the goal or task the action served.
- **Human decisions as entries.** An approval or a review is an entry signed by a key the human holds, not a mutable field. An action that needs approval (an ESCALATE action, or a tool its task's handoff lists) fails verification without an approval before it.
- **Handoffs between ledgers.** When one agent hands work to another, both ledgers commit to it, each citing the other's entry, so a forged or denied handoff shows.
- **Nothing rewritten after it is written.** Status is derived from rollback, approval and review entries.
- **A verifier with three answers.** Verified, broken, or inconclusive, with what it could not check listed. It reads several ledgers at once, and checks any content a record carries against the digest its entry commits to.

TypeScript writes and verifies v0.2 ledgers (`@model-action-protocol/core/v2`); Python verifies them (`map.v2`). The CLI verifies a workstream, the verifier app has a `/workstream` page, and a differential test in CI holds the two verifiers to the same findings.

Still to do:

- **A Python writer**, so Python signs v0.2 records as well as checking them.
- **The executor on top of the entries:** an approve / reject call that writes APPROVAL entries, and an executor for Python, so ESCALATE, RESTORE and COMPENSATE mean the same thing in both languages.
- **The open questions** in §15 of the draft, among them salted digests, who may approve, approvals across ledgers, keys that change over time, and one Ed25519 check for every platform, so that no two verifiers can disagree about a signature.

## Unscheduled

Worth doing; not yet placed in a version.

- Publishing the CLI to npm
- Session binding: a session nonce in every entry hash, against fork and replay
- Concurrency: a lock on `execute`, or optimistic concurrency through `stateVersion`
- One nesting limit, shared by writers and verifiers in both languages
- PII redaction for exports, and an audit-only export (hashes and metadata, no snapshots)
- Encryption at rest for snapshots and exports
- Wrapping an MCP server so every tool call is recorded

## Not planned

- Tool packages for specific vendors. `examples/tools-stripe` shows the pattern; it is small enough to copy.
- Compliance rule packs (SOX, HIPAA, PCI-DSS). Rules belong to the organization that answers for them.
- Anchoring to a transparency log, until someone running MAP needs it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to get involved.
