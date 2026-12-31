# Changelog

## `@model-action-protocol/cli` 0.1.0, and the verifier page — 2026-12-30

### Added — the CLI is on npm

- `npx @model-action-protocol/cli verify ./agent.ledger.json` checks a ledger with nothing to clone or build. `npm install -g @model-action-protocol/cli` installs the `map` command.
- `scripts/pack-cli.mjs` packs it. In the repository the CLI depends on the core by path; on npm it depends on core `^0.3.0`. `scripts/check-cli.mjs` now takes the path of an installed CLI, so a packed one goes through the same checks.
- Its description said that it wraps MCP servers. It doesn't, and the description no longer says so.

### Fixed — verifier page

- The page said the check runs in your browser. It runs on the site's server, and the page now says so.
- It said nothing leaves your browser until you click Verify. That holds for pasted text; a file is sent as soon as it is opened or dropped, and a sample as soon as it is chosen. The page now says that about files.
- The command in the footer and the CLI link in the header used an npm package that did not exist. It does now, and both work.
- `/workstream` scrolled sideways on a phone, and the menu did on the smallest ones. Neither does now.

## `@model-action-protocol/core` 0.3.0 and `model-action-protocol` (Python) 0.1.3 — 2026-12-30

On npm and PyPI. Both were built from `e94756b`. The spec stays at 0.1.0 and gains dated errata (`spec/SPEC.md`, Appendix B). The six frozen fixtures are untouched and verify as before.

### Fixed — hashes the two implementations did not agree on

The README said a ledger written in either language verifies in the other. For three kinds of value that was not true. All three were in the Python implementation, which now matches RFC 8785 and the TypeScript implementation.

- **Numbers.** Floats from 1e-9 up to 1e-4 in magnitude, and floats from 2^53 up to 1e21, were written in Python's `repr` form (`1e-05`, `1e+16`) where RFC 8785 requires the ECMAScript form (`0.00001`, `10000000000000000`). Eight of RFC 8785's own 24 number samples failed. Integers above 2^53 − 1 raised `ValidationError` even when a JSON parser reads them exactly; they are now accepted when the digits survive a round trip through a double, and still refused when they do not.
- **Key order.** Object keys were sorted by code point; RFC 8785 sorts by UTF-16 code unit. The two differ only for keys with characters above U+FFFF next to keys with characters from U+E000 to U+FFFF. `dict` keys that are not strings are now converted the way `json.dumps` converts them before sorting, and two keys that become the same string raise `ValidationError`.
- **`null`.** The Pydantic models dropped an explicit `None` from `Action.output`, `Action.capturedState` and both snapshots, so `"output": null` read from a ledger came back with no `output` at all and a different hash. Two of the frozen fixtures hold `"output": null`; read into the models and verified the way the README showed, `flagged-halt.json` reported corruption at entry 1 and `learning-patterns.json` at entry 4. An explicit `None` is now kept and a field that was never set is left out, in every dump: a plain `model_dump()` or `model_dump_json()` reads back to the same ledger as the wire dump does. For those four fields a plain dump therefore no longer writes `None` for a value nobody set.

**If you have ledgers written by Python 0.1.2 or earlier**, two kinds no longer verify as they are:

- *An action or a critic's verdict holds a float in the two ranges above, or keys in the two character ranges above.* Those ledgers verified in Python and failed in TypeScript; from 0.1.3 they fail in both. The verifier cannot tell such a ledger from a tampered one: both report the first entry whose hash does not match. To check one against the rule that wrote it, verify it with 0.1.2. Such a value in the state alone does not fail `verify_chain`, which checks the chain and not the snapshots; a check of the snapshots against their state hashes does fail.
- *The ledger was saved with a plain `model_dump()` or `model_dump_json()`.* 0.1.2's plain dump wrote `"output": null` and `"capturedState": null` for every entry that had neither, and read them back as absent. They are values now, so such a file reports corruption at its first entry without one. Nothing 0.1.2 hashed held a `null` in those two fields, so the fix is exact: drop them before loading.

  ```python
  def drop_unset_nulls(entry: dict) -> dict:
      action = {k: v for k, v in entry["action"].items() if not (k in ("output", "capturedState") and v is None)}
      return {**entry, "action": action}

  entries = [LedgerEntry.model_validate(drop_unset_nulls(e)) for e in stored]
  ```

Everything else verifies as before. That includes every ledger 0.1.2 wrote through `SQLiteLedgerStore`, `PostgresLedgerStore` or `to_jsonable`, none of which wrote those nulls. `Ledger.export()` returns a model and writes nothing: the rule is the one for however you dumped it. Entries recorded with `output=None` were written without an `output` field and still verify; new entries recorded that way are written with `"output": null`.

**Cost.** Python canonicalization is its own serializer now and is about 1.7× slower than `json.dumps` was: 0.21 → 0.36 ms per hash for a 10 KB state and 21 → 36 ms for 1 MB, measured on one machine (Python 3.14). One `Ledger.append` whose output and two states are each that size goes from 1.1 to 2.0 ms at 10 KB and from 122 to 200 ms at 1 MB; the copy the ledger now takes (see "Fixed — Python ledger") is about 0.17 ms and 17 ms of that.

### Changed — TypeScript rollback and execution (breaking)

Rollback:

- **`rollbackTo` runs compensating actions.** `tool.compensate(input, output)` had no call site: rolling back a COMPENSATE entry marked it rolled back and did nothing else. It now runs, as `tool.restore(capturedState)` does for RESTORE entries, newest entry first.
- **A failed reversal throws.** A reverser that throws raises `RollbackError` (exported). The ledger is left untouched. Before, a failed restore was swallowed and the entry marked rolled back. The error says where the rollback stopped (`phase`: `"plan"`, `"reverse"`, `"state"` or `"record"`), which entry it is about, and which entries are already reversed (`reversed`).
- **A rollback that cannot finish does not start.** Every affected entry is checked before any reverser runs. An entry with nothing to reverse it (no `restore` or `compensate` on its tool, no captured state) raises `RollbackError` with nothing reversed in that attempt.
- **A retry can skip what is already reversed, over any number of attempts.** After a failure the ledger still shows every entry ACTIVE, so a second `rollbackTo` runs the same reversers again: two refunds for one charge. `rollbackTo(entryId, { skip: error.reversed })` leaves those out. `error.reversed` lists the entries reversed in this attempt and those the attempt was told to skip, so the same line is right after a second failure too. `skip` is also the way past an entry that can never be reversed by its tool, once you have put it right by hand. `skip` takes a list of ids, or one id on its own. An id that is not in the ledger, or that names an entry before the target, is refused.
- **A reverser that threw may have taken effect.** A refund can go through and the reply time out. That entry is not in `error.reversed`, and the message says so: check, and add `error.entryId` to `skip` if it did.
- **One rollback of a ledger at a time.** A second `rollbackTo` while the first is running throws. Before, two overlapping calls on different targets could each run every reverser.
- **Only the entries a rollback started with are marked.** The entries of a rollback are fixed when it starts: the target and every later entry still ACTIVE. All of them are marked ROLLED_BACK, those with nothing to reverse included (a plain tool's entry, an ESCALATE entry that never ran, a call that threw, an entry named in `skip`). An entry appended while the rollback runs (another call on the same MAP, or a reverser that records what it does) stays ACTIVE. In 0.2.0, with a store whose writes take time, another call's entry written while the rollback was being recorded was marked ROLLED_BACK without ever being reversed.
- **The order is reversers, then the connected state, then the ledger.** Once every reverser has run, your `setState` is given a copy of the snapshot from before the target; then the ROLLBACK entry is written and the entries are marked. Before, the ledger was written and the state set back before any restore ran.
- **If the state cannot be set back, or the ledger cannot be written, after every reverser ran**, `rollbackTo` throws `RollbackError` with `phase: "state"` (your `setState` threw; the ledger is unchanged) or `phase: "record"` (the store failed). A retry with `skip: error.reversed` finishes the rollback without running a reverser twice; it sets the state back again, to the same snapshot. The rollback entry is now written before the statuses, and the statuses newest first, the store before memory, so a store that fails part-way leaves memory and the store in agreement and the target still ACTIVE. That is the one failure that leaves a trace: the attempt's ROLLBACK entry can already be in the ledger with some entries marked, and the retry writes its own and marks the rest, the first attempt's entry among them. Before, a store error surfaced as a plain `Error` with memory half marked.
- **An entry the store refused is not left in memory.** `Ledger.append` used to keep it, and the next entry chained to one the store never had. If the store wrote the entry and the reply was lost, the entry stands: after a failed write the ledger asks the store whether it holds the entry. A store may say it does not with `undefined` or with `null`. If it cannot be asked at all, the entry is taken as refused.
- **Ledger writes take turns.** `Ledger.append` and `Ledger.rollbackTo` run one at a time, in the order they were asked for, and `Ledger.settled()` resolves when none is in line. Two appends under way at once used to chain to an entry the store had not confirmed. A reload (`Ledger.init()` called again) takes its turn with them. A rollback waits for the writes asked for before it, and `rollbackToSafe()` picks its safe point once they are done. It does not wait for a tool call that is still running: calls on one MAP must not overlap, with each other or with a rollback. The price of taking turns: a store write that never settles keeps its turn, and no later write on that ledger completes, so give the store's client a timeout. (In 0.2.0 the calls after it completed, and the store was left one entry short.)
- **An entry marked ROLLED_BACK is not reversed again.** A second rollback no longer re-runs restores for entries an earlier rollback completed.
- **`Ledger.rollbackTo` refuses a target that is already rolled back.** Called directly, it used to mark the earlier ROLLBACK entry and append a second one. It now throws, as `MAP.rollbackTo` did before.
- **Events.** `rollback:start` is emitted once the checks have passed and before the first reverser runs. `rollback:complete` now comes last, after the reversers, the state and the ledger write; it used to come before any reverser ran. A rollback that throws `RollbackError` emits `{ type: "error", error }`. One refused outright (unknown id, already rolled back, one already running, a bad `skip` id) throws a plain `Error` and emits nothing.
- **`rollbackToSafe` does not follow a link a tool wrote.** A failed correction names the action it was for in `output.correctionFor`, and the safe point is that action. A tool writes its own output, so the name is believed only when it is the entry directly before and the critic corrected it.
- **Ledgers written by 0.2.0** can hold a RESTORE entry with no captured state (that is what a failed `capture()` left behind). `rollbackTo` throws on any range that includes one, before reversing anything: it will not mark a RESTORE or COMPENSATE entry it has no way to reverse. Pass the entry's id as `skip` to roll back past it. 0.2.0 also recorded a correction it applied with no reversal strategy, whatever its tool declared; if that tool reverses its calls today, `rollbackTo` refuses the range the same way, and `skip` is again the way past once you have reversed the correction by hand. Those ledgers also hold each input as it was sent, where 0.3.0 records it as the schema read it (below); if a COMPENSATE tool's schema fills in defaults or converts values, check what its `compensate` makes of the older form before rolling such entries back.
- `executeRollback(ledger, targetId, tools?, options?, applyState?)` takes the tool registry as an optional third argument and a function that sets the state back as an optional fifth. Without tools no reverser runs and every entry from the target onwards is marked, as before; the state is set back only when the fifth argument is given.

Execution:

- **A tool that declares a reversal it has no function for is refused.** RESTORE needs `capture()` and `restore()`; COMPENSATE needs `compensate()`. `defineRestoreTool` and `defineCompensateTool` supply them. A tool built with `defineTool({ reversal: { strategy: "RESTORE" } })` alone used to run, and its rollback did nothing; `addTool` now throws for it, and the executor does not run one that reaches it another way. The same goes for a strategy that is none of the three (it would gate nothing) and for a tool that has a `compensate()` or a `restore()` and declares no strategy (MAP would never call it). The declarative `reversal.compensatingAction` was never dispatched and still is not.
- **A tool cannot be named `ROLLBACK`.** The ledger gives that name to the entries that record a rollback; `registerTool` and `addTool` throw. `executeAction` throws for it too, when it is handed a tool map built by hand, and a critic's correction that names it is recorded as FLAGGED and not applied.
- **Input is validated before anything sees it.** `capture()` used to receive the raw input, ahead of the schema; it now receives what `execute()` receives. An ESCALATE call used to be held for approval before its input was checked; input the schema rejects is now refused as bad input. An input with a member named `__proto__`, at any depth, is refused before the schema reads it: a schema that keeps unknown keys (`z.looseObject`, `.passthrough()`) makes that member's value the prototype of the object the tool receives, so one call could set `input.approved` without sending it.
- **The ledger records the input the tool ran with.** That is the input as the tool's schema read it (for a plain `z.object`: defaults filled in, unknown keys dropped), copied as JSON just before the tool runs (after `capture()`, which is handed the same object and may change it). It used to be the input as it was sent. On rollback `compensate(input, output)` is given a copy of the record, and nothing is read through the schema again: a schema that draws an id or reads the clock gets no second draw, and one that has changed since is not asked. The record is the schema's reading only when that reading is plain JSON. When JSON would change it (the schema made a `Date`, a `Set` or a BigInt of something), the record keeps the input as it was sent, and that is what `compensate` is given. An entry for input the schema rejected records the input as it was sent; if that is not a JSON object, the entry's input is `{}` and what was sent is kept as `output.received`. (When keeping it there would nest the output deeper than 64 levels, a note takes its place.)
- **Once a tool has run, there is an entry for it.** An output the ledger cannot hash (`NaN`, `Infinity`, a BigInt, a cycle), a critic that throws, a verdict holding such a value, and a connected state that could no longer be read each used to throw out of `execute()` after the tool had run, leaving nothing in the ledger. The entry is now written FLAGGED, and the run halts unless `pauseOnFlag` is `false`. A value in the action or the verdict that the ledger does not record as it is goes in reduced form (a number that is not finite as `null`, a BigInt as its digits, a cycle cut, a value nested deeper than 64 levels as a note of that), and the entry's reason says so. Such an output is reduced when the entry is written, not when the tool returns. A state that could not be read after the call is recorded as the string `"[unreadable]"`, one that holds a BigInt, a cycle or nesting deeper than 64 levels in reduced form, and for neither is the critic asked. One exception is left: a store that fails. If it refuses the write, `execute()` throws, and the action is not in the ledger; if it never answers, `execute()` does not settle.
- **A call MAP could not record does not run.** If the connected state cannot be read or recorded before a call (`getState` throws, or returns a BigInt, a cycle, or a value nested deeper than 64 levels), `execute()` throws and nothing runs: a rollback sets the state back to that snapshot, and MAP does not run a tool from a state it has no snapshot of. This refusal leaves no entry, since an entry holds the state before it. Two more leave none, as in 0.2.0: a call that names a tool nobody registered, and a call before `connectState()`. Both throw. A call whose input the ledger could not hold is refused before the tool runs, with a FLAGGED entry.
- **The ledger records JSON copies, taken when it is given a value.** A tool's output is copied as it returns, the connected state when it is read, and the input and what `capture()` returned before the tool runs. An entry and its hash are made from those copies, so an entry holds what a store would hold: a `Date` is its ISO string, a `Map` or a `Set` an empty object, a member that is `undefined` or a function is absent, and an invalid `Date` or a hole in an array is `null`. In the connected state a number that is not finite is `null` as well, with no flag, as 0.2.0 recorded it; a rollback sets the state back in that form. Before, an entry held the caller's own objects: a tool that went on changing a record it had returned changed the entry after it was hashed, and `verifyIntegrity()` then reported corruption. `restore()` and `compensate()` are given copies of the record, so they receive JSON (a `Date` in a tool's output reaches `compensate()` as a string). `Ledger.append` throws, and writes nothing, for an action or a critic's result holding a value JSON cannot hold exactly (a number that is not finite, a BigInt, a cycle), and for a state holding a BigInt or a cycle. What `getLedger()` returns and what an event carries are the ledger's own entries, not copies: read them, do not change them.
- **The critic is handed JSON copies, and a rule written against live objects can go quiet.** The copies are made when the critic reads them; 0.2.0 handed it the tool's own objects. A `Date` in an output or in the state now reaches a rule as a string, and a string compared with a `Date` is `false` both ways: a rule such as `output.due > deadline` that flagged in 0.2.0 passes, and nothing says so. Parse it first (`new Date(output.due)`). A `Map` or a `Set` arrives as an empty object and a class instance as a plain one: a rule that calls a method on one throws, and the action is FLAGGED, while one that reads `map.size` gets `undefined`. Four of the members a critic is handed (`action`, `stateBefore`, `stateAfter`, `previousActions`) can be read and not assigned: in a module, `params.stateAfter = …` throws, which flags the action. One exception: an output JSON cannot hold reaches the critic as the tool's own object.
- **A value nested deeper than 64 levels is not recorded as it is** (`MAX_NESTING`, exported). An input or a `capture()` result over the bound is refused before the tool runs. An output over it is recorded as `{ unrecordable: "nested deeper than 64 levels" }` and the entry FLAGGED. A connected state over it stops the call before it runs, or, once the tool has run, is recorded that way with the entry FLAGGED. `Ledger.append` throws a `RangeError`. Each reader of a ledger gives up at a depth of its own (this engine where its stack ends, which moves with the call under way; pydantic's JSON reader at 200 levels), so without a bound a value could be hashed at one point of a call and not at the next, and an entry written here could fail to load in Python. The bound is on what is written: a ledger that already holds a deeper value is read, verified and rolled back as before, and the ROLLBACK entry of such a rollback carries the deep state it sets back. If a tool returns a deeper tree, flatten it or pass it as a JSON string.
- **Every critic fails closed, not only the LLM critic.** A critic that throws, returns something that is not a verdict, or says CORRECTED with no correction is recorded as FLAGGED. A hand-written critic that returned CORRECTED alone used to be logged and the run went on. So is a result that is not the protocol's `CriticResult` to the letter (spec §4.2 and §4.3), which the other implementation could not read back: a `cost` with members missing, a token count or a latency that is not a whole number of 0 or more (round a `performance.now()` difference), or a `correction` or a `cost` with a member the spec does not name. 0.2.0 recorded all of these as given. A `cost.costUsd` that is `null` counts as not given. Four members of a result are read (`verdict`, `reason`, `correction`, `cost`); anything else on the result itself stays out of the entry. This is the executor's check: `Ledger.append`, called directly, records the result it is given.
- **CORRECTED with `autoCorrect: false` halts.** The correction is recorded and not applied, a `flagged` event is emitted, and the run stops as it does for a flag (`pauseOnFlag: false` lets it go on). `run()` counts it in `flagsRaised`. Before, the rejected action stood and the run reported `success: true` with no flags.
- **A critic's correction goes through the same gate as any other action.** A correction that named an ESCALATE tool used to execute it with no approval; it now halts and logs a pending entry. Its input reaches the gate as the critic gave it, so one with a member named `__proto__` is refused there as an agent's would be. A correction's entry records its reversal strategy and captured state, so it can be rolled back.
- **A correction that cannot be applied is logged and halts.** One that fails, names a tool nobody registered, or is refused at the gate used to vanish, and the run went on with the rejected action in place. It is now a FLAGGED entry whose output names the entry it was for (`correctionFor`), and `rollbackToSafe()` goes back to before that entry, not just before the failed attempt.
- **A RESTORE tool whose `capture()` throws, returns `undefined`, or returns anything but plain JSON does not run.** The failure is logged as a FLAGGED entry. Return `null` from `capture()` when there was no prior state. Before, the tool ran anyway and the entry could not be restored. "Anything but plain JSON" is a value the ledger does not record (a number that is not finite, a BigInt, a cycle, nesting deeper than 64 levels) and also one JSON would change: a `Date`, a `Map`, a `Set` or a class instance, anywhere in what `capture()` returns. `restore()` is given the JSON copy the ledger holds, so it would be handed something `capture()` never returned (a `Map` comes back as `{}`), and the rollback would report success. Convert such values yourself: `date.toISOString()`, `Object.fromEntries(map)`. In 0.2.0 such a tool ran, and within one process `restore()` was given the live object.
- **A RESTORE tool that throws keeps its captured state.** It may have written before it threw. The FLAGGED entry now records `reversalStrategy` and `capturedState`, so a rollback puts the prior state back. A COMPENSATE tool that throws has no output to compensate with, and its entry still declares nothing to reverse.
- **`run()` reports `success: false` when `maxActions` cuts it short.** It used to report `true` with actions left undone.
- **`run()` returns its result when the state cannot be read once the run is over.** `finalState` is then `undefined`. That last read used to throw, and the caller lost the result of a run whose entries were already written.
- **A ledger loaded from a store verifies as it was written.** The SQLite and PostgreSQL adapters returned the schema's copy of each row, which leaves out any member the schema does not name. An entry whose action or critic result held one (a hand-written critic's extra field, say) was hashed with it and read back without it, so `verifyIntegrity()` failed after a reload. The adapters still check each row against the schema, and now hand back `action` and `critic` as they were stored.

**Cost.** The copies are not free. One `execute()` with a rule critic and no rules, its output and the connected state of the same size, measured on one machine (Node 20): 0.68 → 0.93 ms at 10 KB and 69 → 94 ms at 1 MB, about 1.4× what 0.2.0 took. A critic pays for the copies it reads: with one rule that reads the action and both states the same calls take 1.28 ms and 129 ms, about 1.8× 0.2.0's. A critic that reads `previousActions` (the LLM critic does) is handed a copy of every earlier action, once per call: with a ledger of 1,000 entries of 2 KB each that adds about 7 ms to a call, and about 29 ms at 4,000 entries, where 0.2.0 took under 0.2 ms.

The rollback rule is the one the Python implementation has had since 0.1.0-rc2: newest first, stop on the first failure, change nothing in the ledger. The check before anything runs, `skip`, and the one-at-a-time rule are TypeScript only; in Python a retry runs every reverser again.

### Fixed — Python ledger

- **The ledger stores copies.** `Ledger.append` kept the `Action` and the `CriticResult` it was given, so a tool that went on changing a dict it had returned changed the entry after it was hashed. The README's own quick start did exactly that: its reverser sets `status = "cancelled"` on the record its tool returned, and its last line, `assert verify_chain(chain) == {"valid": True}`, failed. `append` now stores deep copies, and `rollback_to` hands each reverser a copy of the action and of its output. `Ledger.rollback_to` returns a copy of the target's snapshot: it used to return the entry's own object, so a caller that adopted it as live state and went on changing it changed the ledger. A test runs the README's quick start as written.
- **Not copied:** the critic is handed the `Action` you passed to `Map.execute`, before the ledger copies it. What a critic changes in place is what is recorded.
- **What cannot be copied is not recorded.** An action holding a value `copy.deepcopy` cannot take (a `dict` subclass that will not pickle, an object whose `__deepcopy__` raises) now raises out of `Map.execute`, and no entry is written. 0.1.2 recorded it.
- **The copy costs depth on Python 3.14.** With the default recursion limit, `Ledger.append` there took an output nested about 990 levels and now takes about 495, which is what a state always took. On Python 3.10 it took about 495 before and after. Python has no nesting bound of its own, and its own limits do not line up: `export().model_dump_json()` writes values nested up to about 253 levels, and `LedgerExport.model_validate_json` reads them up to 196 (pydantic's JSON reader stops at 200). `LedgerExport.model_validate(json.loads(text))` reads what `append` can write. The TypeScript implementation records no new value nested deeper than 64 levels, so a ledger it wrote loads either way.

### Fixed — LLM critics

- **TypeScript `createLLMCritic` flagged every action.** It passed AI SDK v6 an `output` option in a shape the SDK rejects, the call threw, and the critic failed closed: every verdict was `FLAGGED: Critic unavailable`. It now calls `generateText({ model, system, prompt })`, reads the JSON verdict from the text, and validates it. `model` is whatever your `generateText` takes: an AI Gateway id such as `anthropic/claude-haiku-5.5`, or a provider model object.
- **Python `llm_critic` read only the first content block.** A model that thinks before it answers returns a `thinking` block first, so the verdict was never found and every action was flagged. It now reads the text blocks wherever they are. The default `max_tokens` goes from 1024 to 16000, a ceiling that leaves room for that thinking; a model with a lower output cap needs it passed explicitly.
- **The reply has to be one JSON object and nothing else**, apart from one code fence around it, in both languages. A reply that only contains an object is FLAGGED: a model that refuses in prose can quote the very verdict a tool's output told it to give. So is a CORRECTED verdict with no correction, which would otherwise leave the bad action in place and the run going. Python used to fill a missing `reason` or correction field with an empty value; it now flags the reply, as TypeScript does.
- **Three things are read from a reply: `verdict`, `reason`, `correction`.** TypeScript's reader would validate a `cost` the model wrote and keep it in the hashed entry, where Python ignored it; neither keeps it now. A correction with anything beyond a tool and an input is FLAGGED in both (TypeScript's reader would drop the extra and apply the rest).
- **A reply whose verdict holds a value the ledger cannot hash is FLAGGED.** That is a value in the three members that are read. `1e999` is valid JSON and reads as infinity. A 64-bit id is valid JSON and no double holds it: `JSON.parse` rounds it without a word, so a correction naming one record would be applied to another. A string with a lone surrogate has no canonical form. In Python 0.1.2 all three passed the critic and then raised out of `Map.execute` with the action unrecorded. Python's reader also took `NaN` and `Infinity`, which are not JSON. An integer no double holds exactly is refused wherever it stands in the reply, since one parser rounds it and the other cannot read 5,000 digits at all.
- **A reply nested deeper than 64 levels is FLAGGED.** Each parser stops at a depth of its own, so without a fixed bound a deep enough reply would be read by one critic and flagged by the other.
- **A correction with a member named `__proto__` is FLAGGED**, at any depth. Zod drops such a member from a record without a word, so TypeScript would apply the rest of the correction where Python kept the member, and the two would record different corrections for the same reply.
- **Only JSON whitespace is trimmed** around the object, in both. `trim()` and `str.strip()` disagree on what whitespace is (`trim()` takes a byte order mark; `str.strip()` takes U+0085 and U+001F), so neither is used.
- **Python's `Map` checks every critic's verdict**, not only the LLM critic's: one the ledger cannot hash, or a return value that is not a `CriticResult`, is recorded as FLAGGED. `llm_critic` no longer lets a `RecursionError` from a deeply nested reply escape.
- **Tool data cannot close its fence.** Both prompts wrap the data in tags, and neither escaped it, so an output holding `</output></action-data>` ended the block early. `<`, `>` and `&` in the data are now escaped. The system prompts now call every data block untrusted (the state before and after, and in TypeScript the earlier actions, as well as the action); they used to name the action block only. The goal, which your own code passes in, is not one of them.
- Both still fail closed: a reply that cannot be read, or a call that fails, is FLAGGED.
- **The two critics are held to one set of replies.** `spec/vectors/v0.1/critic-replies.json` holds 95 replies and what a critic has to make of each; both test suites read it.

### Added
- **Critic reply vectors** at `spec/vectors/v0.1/critic-replies.json` — see "Fixed — LLM critics" above. Informative: how the two reference critics read a reply is not part of the wire format.
- **Canonicalization vectors** at `spec/vectors/v0.1/canonicalization.json` — 57 numbers (RFC 8785 Appendix B, the ranges above, and controls on either side of them), 11 documents, a two-entry chain, and five informative rows for input outside RFC 8785's domain. Both test suites read the one file. See `spec/vectors/README.md`.
- **Cross-language differential test** — `npm run test:differential`. Each implementation writes random ledgers with its own `Ledger` class; the other verifies the chain and the snapshots, and a tamper control checks that verification can fail. The seed is printed and a failure names the command that replays it.
- **CI runs Python.** pytest on Python 3.10 (with the oldest supported Pydantic, 2.5), 3.12 and 3.14; the differential test at 1,000 ledgers a side; and a CLI check that a valid fixture verifies and a tampered one does not. Before, CI ran the TypeScript suite only.
- Tests for both LLM critics (the TypeScript one against the AI SDK's own mock model) and for rollback.
- `MAX_NESTING` and the `StateSnapshot` type are exported from `@model-action-protocol/core`; `Ledger` gains `settled()` and `writing`.
- **Web verifier** at `apps/verifier/` — paste any MAP ledger to see chain integrity, critic verdicts, and state diffs. Runs at `verify.modelactionprotocol.org`. Encodes shareable links via gzipped URL fragments (no server storage). OG card with side-by-side VERIFIED/TAMPERED preview.
- **`@model-action-protocol/cli`** at `packages/cli/` — `map verify <ledger.json>` (also reads stdin), `--json` for machine-readable output. Reuses `verifyChain` from core.
- **Distribution sample fixtures** at `apps/verifier/public/` — refund-flow ledger (valid + tampered) for the verifier's "try a sample" buttons. Conformance fixtures in `spec/fixtures/v0.1/` remain canonical.
- npm workspaces wiring (`packages/*`, `apps/*`).

### Added — MAP v0.2, working draft

Not frozen. The format can still change, and a v0.2 ledger written today may not verify under the final text. v0.1 and everything in this release that serves it are unaffected; none of it depends on the draft.

- **The draft:** `spec/SPEC-v0.2-draft.md`. Every entry signed and hashed whole; handoffs committed in both agents' ledgers; human decisions as signed entries; status derived, never rewritten; three results. §14 says what it does not prove and §15 lists the open questions.
- **TypeScript**, as `@model-action-protocol/core/v2`: `SignedLedger` writes signed records of every kind; `verifyLedger` and `verifyWorkstream` check them; `readJson` reads a file the one way §12.1 allows. Ed25519 comes from the platform's WebCrypto, with no new dependency.
- **Python**, as `map.v2`, with the optional `v2` extra (`cryptography`): `verify_ledger`, `verify_workstream` and `read_json`. Python does not write v0.2 ledgers yet.
- **Fixtures and vectors:** `spec/fixtures/v0.2/` holds an HR → finance → payroll workstream, its key set, and five altered copies, each with the result it must give. `spec/vectors/v0.2/reading.json` holds 70 files and whether a reader must take or refuse each.
- **CLI:** `map verify a.json b.json … --keys keys.json` verifies v0.2 ledgers as one workstream. Exit code `3` means inconclusive: nothing failed, and something could not be checked.
- **Verifier app:** a `/workstream` page with a lane per ledger, the handoffs between them, review coverage, approvals, and what can still be undone.
- **CI:** `npm run test:differential-v2`. The two verifiers check 2,000 random and damaged workstreams per run and must agree on every finding. Every named kind of damage (164) is the focus of a case in turn, so each is applied seven or eight times a run, and a run in which one finds no place fails.
- **`python/scripts/mutate_v2.py`** checks that test. It seeds 129 bugs into the Python verifier, each into a copy of its own, and runs the differential on each at CI's size. The differential catches 125; the other four cannot change a finding, and the script says why for each.

Three things the differential test found while the draft was written. Each is now a rule of the draft:

- **The two languages read JSON differently.** Handed the 70 files in `reading.json`, `JSON.parse` disagrees with the rules on 10 and `json.loads` on 12. Both implementations now read through one small function that follows §12.1.
- **A signature header had more than one spelling.** A header carrying a 5,000-digit member verified in TypeScript and failed in Python. §6 now allows one spelling: the canonical JSON of `alg` and `kid` alone, compared as text.
- **A key of small order verified anything.** With such a key in the key set, one fixed signature verified for every entry, in both languages. §7 now takes only a point of the prime-order subgroup.

### Docs

- `README.md`, `ROADMAP.md`, `python/README.md` and `packages/cli/README.md` now say what v0.1 does and does not do: nothing is signed; agent identity and approval are data shapes, not enforcement; Python records actions and does not execute them; the CLI is not on npm.
- `spec/SPEC.md` errata: §5 required the `jcs` package for Python and forbade implementing canonicalization directly, which the Python implementation never followed. The requirement is now the output (RFC 8785, held by the vectors). §5.1.1 (`null` is a value) and §5.3 (the number domain) are added; Appendix A lists `edge-cases.json`.

### Corrections to earlier entries

- **v0.1.2 below says 0.1.1 "has been yanked from PyPI".** As of 2026-12-19 it has not: PyPI lists both 0.1.1 files as not yanked.
- **v0.1.0 below says the fixtures "verify byte-identical in both directions".** True of the six fixtures verified as the JSON they are, which hold no value from the ranges under "Fixed" above. Read into the 0.1.2 Pydantic models first, two of them did not verify (see `null` above).
- `@model-action-protocol/cli` was not on npm before 2026-12-30, so the install commands in earlier READMEs did not work.

## v0.1.2 (Python reference implementation) — 2026-04-25

Fix metadata/runtime version drift caught immediately after publishing v0.1.1.

- `pyproject.toml` and `python/src/map/_version.py` were out of sync: PyPI metadata said `0.1.1` but `import map; map.__version__` returned `0.1.0`. The library worked correctly; only the version constant was wrong, which would mislead anyone introspecting the installed package.
- v0.1.1 has been **yanked** from PyPI (the wheel is still downloadable for anyone who pinned to it, but `pip install model-action-protocol` now resolves to v0.1.2).

## v0.1.1 (Python reference implementation) — 2026-04-25

Pre-publish package rename. No code changes from v0.1.0; same surface, same wire format, same conformance.

- **PyPI distribution name: `model-action-protocol`** (was `map-protocol`). The original name was already taken by an unrelated project on PyPI ("MAP v1: deterministic identifiers for structured descriptors"). The new name matches the npm scope `@model-action-protocol/core` for symmetry — both packages are now `model-action-protocol`.
- **Import name unchanged: `import map`.** Only the distribution name (the string after `pip install`) moved.
- All 13 references swept across README, docstrings, examples, tests, plan, and design doc.

The v0.1.0 git tag remains on `b6d32e4` for historical record but should not be installed from. Use v0.1.1 for any actual install.

## v0.1.0 (Python reference implementation) — 2026-04-25

First feature-complete release of `model-action-protocol` on PyPI. Conforms to MAP spec v0.1.0.

**Includes everything from rc1 through rc3** plus the demo artifacts:

- `python/examples/quickstart.ipynb` — narrated Jupyter walkthrough; cross-language conformance proof in the last cell.
- `python/examples/fastapi_app/` — HTTP service wrapping the canonical scenario; demonstrates `asyncio.to_thread()` for sync MAP from async FastAPI handlers (eliminated in v0.2 via `AsyncMap`).
- `python/tests/test_sdk_integration.py` — mocked Anthropic tool-use loop, runs every PR.
- `python/tests/test_sdk_integration_live.py` — same scenario, real API, gated on `ANTHROPIC_API_KEY` (nightly).

**Verification at release:**

- 108 Python tests pass (snapshot, ledger, map, learning, persistence, conformance, SDK integration). 1 Postgres test + 2 live SDK tests skipped on missing env vars.
- 146 TS tests pass under the JCS-migrated reference impl.
- Cross-language fixtures verify byte-identical in both directions across all 6 v0.1 fixtures (semantic + edge cases).
- Wheel built clean; `twine check` passes; clean-venv install works on Python 3.14.
- `npm publish --dry-run` clean for the migrated `@model-action-protocol/core@0.2.0`.

**Distribution:** `pip install model-action-protocol`. Source: [`python/`](python/). Spec: [`spec/SPEC.md`](spec/SPEC.md).

## v0.1.0-rc3 (Python reference implementation) — 2026-04-25

Two real bugs surfaced while building the FastAPI demo. Both are
correctness fixes, no API changes.

- **SQLite store is now thread-safe.** `SQLiteLedgerStore` opened the
  connection on the main thread; FastAPI handlers run sync MAP code
  inside `asyncio.to_thread()` worker threads, which raised
  `sqlite3.ProgrammingError: SQLite objects created in a thread can only
  be used in that same thread`. Now uses `check_same_thread=False` and a
  re-entrant lock around all DB operations. SQLite itself is thread-safe
  in default builds; the cpython wrapper's check was conservative.
- **`Ledger.append` is now atomic across the in-memory cache and store.**
  The old order — append to cache, then persist — left the cache and
  disk diverged on store failure. New order — persist first, then
  append to cache — means a failed store call leaves the ledger
  unchanged from the caller's perspective (no torn state).

108 Python tests pass + 1 Postgres skipped + 2 live SDK skipped on
missing keys. FastAPI demo smoke test now succeeds end-to-end:
place / flag / rollback / inspect ledger.

## v0.1.0-rc2 (Python reference implementation) — 2026-04-25

Verification-pass fixes from rc1 review. One real behavior change:

- **Rollback semantics locked, behavior changed** (`Map.rollback_to`).
  rc1 silently absorbed reverser failures and marked all entries
  `ROLLED_BACK` regardless. rc2 stops on first failure, propagates the
  exception (`NotReversible` or `ReversalFailed`), and leaves the ledger
  untouched — no entries marked, no `ROLLBACK` record appended. This is
  "all-or-nothing at the ledger layer." Side effects from already-completed
  reversers persist (MAP cannot un-cancel an order); the docstring is now
  explicit about this. Reversers also run in **reverse-sequence order**
  (newest first), matching saga compensation conventions.
- **Decorator stack collisions now warn.** Stacking `@m.reversible` and
  `@m.escalate` on the same function used to silently overwrite the first
  registration. rc2 emits a `WARNING` under logger `map.reversal` on
  overwrite. Pass `replace=True` to silence intentional overwrites.
- **`tool_schema` now resolves PEP 563 string annotations.** The Anthropic
  tool definition shape works for functions with `from __future__ import
  annotations` — primitive types now produce `{"type": "string"}` etc.
  rather than `{}`.
- **`LearningEngine.export_fine_tuning_data` format documented.** The
  export is **MAP-native, not provider-native** — neither OpenAI's
  fine-tune JSONL nor Anthropic's. Docstring now explicit; converters
  may ship in `map.learning.adapters` in a future minor release.
- **`python/.gitignore` added.** Excludes `__pycache__/`, `*.pyc`,
  `.venv/`, build artifacts, and tooling caches. The .pyc files that
  shipped in rc1's commit are removed from tracking.

105 Python tests pass (was 97; +5 verification tests).

## v0.1.0-rc1 (Python reference implementation) — 2026-04-25

Feature-complete v0.1 Python library. Demos + final release prep pending.

- **Surface:** `Map` orchestrator, `Action`, `Ledger`, `LedgerStore` (`MemoryStore`, `SQLiteLedgerStore`, `PostgresLedgerStore`), `Critic` family (`rule_critic`, `llm_critic`, `tiered_critic`), `ReverserRegistry` with `@reversible` / `@compensate` / `@restore` / `@escalate` decorators, `LearningEngine`, `wrap_tool_call` Anthropic integration primitive, layered `MapError` hierarchy.
- **Conformance:** Verifies every `spec/fixtures/v0.1/*.json` byte-for-byte under the vendored JCS canonicalization; Python-generated ledgers verify under the TS reference impl (`src/__tests__/python-output-conformance.test.ts`).
- **Tests:** 97 passing on Python (snapshot, ledger, map, learning, persistence, conformance) + 146 on TS = 243 total.
- **Pending for 0.1.0 final:** Jupyter notebook demo (`python/examples/quickstart.ipynb`), FastAPI mini-app (`python/examples/fastapi_app/`), mocked + live SDK integration tests, PyPI publish.

If the demos surface API friction, expect a `v0.1.0-rc2` before `v0.1.0` ships to PyPI.

## v0.1 frozen — 2026-04-25

The protocol specification, conformance fixtures, plan, and Python design choices are frozen at v0.1. Future minor changes to any of these require a new spec version (`v0.2`) and a corresponding fixture directory (`spec/fixtures/v0.2/`).

**Frozen artifacts:**
- `spec/SPEC.md` v0.1.0 — wire format, JCS canonicalization (RFC 8785), §6.4 worked example with pinned hash `25d29bc25a183ebdb29b70b6a03ed2ad8d31033d1fb6347f656b21d7e9efb650`.
- `spec/fixtures/v0.1/` — 6 conformance fixtures (pass-only, corrected-mid-chain, flagged-halt, rollback-and-resume, learning-patterns, edge-cases). Immutable.
- `docs/v0.1-plan.md` — implementation plan for the Python reference SDK.
- `python/DESIGN.md` — Python implementation design choices (Pydantic v2, sync-all-the-way-down, Protocol interfaces, layered errors, vendored JCS).

**Verification at freeze:**
- TS test suite: 146 passing (61 original + 53 conformance + 32 reverse-direction).
- Python test suite: 73 passing (12 snapshot + 11 ledger + 50 conformance) under the pre-refactor `model_action_protocol/` package; refactor to `map/` package follows.
- Cross-language conformance proven byte-identical in both directions across all 6 v0.1 fixtures.

**Local git tags created:** `v0.1-spec-frozen`, `v0.1-design-frozen`, `v0.1-plan-frozen`. Pushing the tags is a separate decision.

**Pending:** Python reference implementation refactor (sync conversion, package rename to `map/`, vendor JCS, layered exceptions, py.typed). See `docs/v0.1-plan.md`.

## 0.2.0 (2026-04-25)

**Breaking change.** Adopted RFC 8785 (JCS) for JSON canonicalization. Hash outputs change for every entry; ledgers produced by 0.1.x will not verify under 0.2.0 and vice versa. This is a one-time migration to align with the new spec at `spec/SPEC.md`.

### Why

The 0.1.x line used a custom recursive key-sort canonicalization. The Python SDK (forthcoming) and any future ports require a standardized canonicalization to guarantee byte-identical hashes across languages. RFC 8785 is the standard answer; both `canonicalize` (npm) and `jcs` (PyPI) implement it. Specifying "MAP uses RFC 8785" in the spec replaces a multi-page edge-case appendix on numbers, unicode, key ordering, and null handling — and gives the protocol a real standards anchor.

### Changes

- **Added.** RFC 8785 canonicalization via `canonicalize` (npm dependency).
- **Added.** `spec/SPEC.md` — standalone wire-format specification, version 0.1.0. Both this implementation and the forthcoming Python SDK conform to it.
- **Removed.** `MAPConfig.serializeState` and `captureSnapshot`'s `customSerializer` argument. Custom serializers conflict with the JCS conformance requirement; users who need pre-processing should transform state before passing it to `MAP.execute()`.
- **Hash format.** Entry-hash payloads are now JCS-canonicalized (lexicographic key order). State hashes were already key-sorted — values are unchanged for typical JSON state.

### Migration

Existing user databases are no longer verifiable under 0.2.0. There is no migration path that preserves existing hashes — the canonicalization rule changed by design. Users with persisted ledgers should:

1. Export the existing ledger as JSON via `map.exportLedger()` while still on 0.1.x.
2. Archive the export with a note that it is a "legacy 0.1.x" artifact.
3. Restart the ledger under 0.2.0 from scratch.

If preserving the audit trail across the version boundary is critical, pin to 0.1.2 until you can replay the ledger.

## 0.1.0 (2026-04-09)

Initial release of `@model-action-protocol/core`.

### Features

- **Cryptographic Provenance Ledger** — SHA-256 hash-chained, append-only action log with full state snapshots
- **Self-Healing Critic Loop** — Tiered model routing with PASS / CORRECTED / FLAGGED verdicts
- **Reversal Schema** — COMPENSATE, RESTORE, and ESCALATE strategies for typed rollback
- **State Rollback** — One-click revert to any prior ledger entry, rollback logged as provenance
- **Multi-Agent Provenance (KYA)** — Agent identity, authorization grants, ephemeral lifecycle tracking
- **Human-on-the-Loop Approval** — Pending/approved/rejected workflow for flagged actions
- **Learning Engine** — Rule extraction, fine-tuning export, and agent memory from correction history
- **Tool Builder** — `defineTool`, `defineRestoreTool`, `defineCompensateTool`, `defineEscalateTool` helpers
- **Real-Time Events** — Event-driven architecture for UI integration
