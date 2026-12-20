# model-action-protocol (Python)

Python implementation of the [Model Action Protocol](../spec/SPEC.md): a tamper-evident ledger of an agent's actions, a critic, and rollback.

This package conforms to MAP spec version `0.1.0`. It and the TypeScript reference implementation produce the same hashes for the same inputs. Three things hold them to that: the frozen fixtures in `../spec/fixtures/v0.1/`, the RFC 8785 vectors in `../spec/vectors/v0.1/`, and a differential test in CI where each implementation verifies random ledgers the other just wrote.

## Install

```bash
pip install model-action-protocol
```

Optional extras:

```bash
pip install "model-action-protocol[anthropic]"   # LLM critic and tool wrapping via the Anthropic SDK
pip install "model-action-protocol[postgres]"    # Postgres store (psycopg 3)
pip install "model-action-protocol[fastapi]"     # FastAPI demo deps
pip install "model-action-protocol[all]"
```

The SQLite store uses the standard library and needs no extra. Everything in v0.1 is synchronous; from async code, call it with `asyncio.to_thread()` (the FastAPI example does).

## The v0.2 draft: verifying a workstream

`map.v2` verifies ledgers written to the MAP v0.2 working draft (`../spec/SPEC-v0.2-draft.md`): signed entries, and handoffs between agents committed in both agents' ledgers. The draft is not frozen, and a v0.2 ledger written today may not verify under the final text. It needs the `v2` extra:

```bash
pip install "model-action-protocol[v2]"
```

```python
from pathlib import Path
from map.v2 import read_json, verify_workstream

ledgers = [read_json(Path(name).read_bytes()) for name in ("hr.json", "finance.json", "payroll.json")]
keys = read_json(Path("keys.json").read_bytes())

result = verify_workstream(ledgers, keys)
print(result["result"])  # "verified", "broken" or "inconclusive"
for finding in result["failures"] + result["unchecked"]:
    print(finding["ledger"], finding.get("sequence"), finding["check"], finding["message"])
```

`read_json` reads a file the one way the draft allows (§12.1). `json.loads` reads some files differently from the TypeScript verifier, so read v0.2 files with `read_json`. Python verifies v0.2 ledgers and does not write them yet: TypeScript's `SignedLedger` (`@model-action-protocol/core/v2`) does. In CI, this verifier and the TypeScript one check thousands of random and damaged workstreams and must agree on every finding. `../spec/fixtures/v0.2/` holds a workstream to try it on.

## Quickstart

See `examples/quickstart.ipynb` for the full Jupyter walkthrough and `examples/fastapi_app/` for an HTTP service template.

## What v0.1 does, and what it leaves to you

Python v0.1 **records** actions; it does not execute them. You call your tool, then hand `Map.execute` an `Action` describing what happened. That shapes what the decorators mean:

| Decorator | What it does | On `rollback_to` |
|---|---|---|
| `@m.reversible(reverser=fn)` | Registers `fn` as the reverser for the tool | `fn(action, output)` runs |
| `@m.restore(capture=..., reverser=fn)` | Registers `fn`; attaches `capture` to the function as `.capture` | `fn(action, output)` runs. MAP does not call `capture` for you: call it before the tool and put the result on the `Action` as `capturedState` |
| `@m.compensate(compensating_tool=...)` | Records the compensating tool's name on the reversal schema | Raises `ReversalFailed`. There is no tool registry to dispatch through; use `@m.reversible` to run a compensating call |
| `@m.escalate(approver=...)` | Records the approver | Raises `ReversalFailed`. The decorator does **not** stop the function from running; your runtime has to ask first |

`Map.rollback_to(entry_id)` runs reversers newest entry first. If one raises, `rollback_to` raises `ReversalFailed` (the reverser's own exception is its `__cause__`) and the ledger is left exactly as it was: nothing is marked rolled back and no rollback entry is written. `ReversalFailed` names the tool, not the entry, and does not say which reversers had already run. An entry that cannot be reversed is found when the rollback reaches it, after the newer entries have been reversed. Reversers that already ran have changed the outside world; make them idempotent, because a retry runs them again. (The TypeScript `rollbackTo` checks every entry before it starts and takes a `skip` list for retries; Python v0.1 has neither.)

The TypeScript implementation has an executor, so there ESCALATE tools halt before they run, RESTORE tools capture automatically, and COMPENSATE tools run their compensating function on rollback. Closing that gap in Python is on the [roadmap](../ROADMAP.md).

## What the ledger holds

- **Copies.** `Ledger.append` stores deep copies of the `Action` and the `CriticResult` it is given, and of the two states. What your code does to those objects afterwards does not reach the entry. `rollback_to` hands each reverser a copy of the action and of its output, so a reverser may change what it is given, and `Ledger.rollback_to` returns a copy of the snapshot. (0.1.2 kept your objects: a reverser that marked the record its tool had returned changed an entry whose hash was already fixed, and the chain stopped verifying.)
- **What cannot be copied is not recorded.** An action holding a value `copy.deepcopy` cannot take (a `dict` subclass that will not pickle, an object whose `__deepcopy__` raises) raises out of `Map.execute`, and no entry is written. Hand the ledger plain `dict`, `list`, `str`, numbers, `bool` and `None`.
- **Not copied: what the critic is given.** The critic is handed the `Action` you passed to `Map.execute`, before the ledger copies it. What a critic changes in place is what is recorded.
- **Entries are yours to read, not to change.** `get_entries()` returns the ledger's own entries.
- **No nesting bound.** The TypeScript implementation records no new value nested deeper than 64 levels. Python sets no bound, and its own limits do not line up: with the default recursion limit `Ledger.append` records an output nested up to about 495 levels, `export().model_dump_json()` writes up to about 253, and `LedgerExport.model_validate_json` reads up to 196 (pydantic's JSON reader stops at 200). `LedgerExport.model_validate(json.loads(text))` reads what `append` can write. Better: keep what you record shallow.

## Numbers and `None`

- **Numbers are JSON numbers**, which are IEEE 754 doubles (RFC 8785 §3.1). A `float` is hashed as the double it is. An `int` is hashed as the double a JSON parser would read from its digits, and refused with `ValidationError` if that would lose digits. Carry 64-bit ids and other large integers as strings.
- **`None` is `null` where the spec says "any JSON value"**: `Action.output`, `Action.capturedState`, and the two snapshots. An action recorded with `output=None` hashes with `"output": null`; an action recorded with no output at all hashes without the field. Every dump keeps the two apart, a plain `model_dump()` included: it leaves out a field that was never set, so whatever you dump reads back to the same ledger. Other optional fields are left out of the wire dump when they are `None`.

## The LLM critic

```python
import anthropic
from map import llm_critic

critic = llm_critic(anthropic.Anthropic(), model="claude-haiku-5-5")
```

The critic asks the model for one JSON object and reads three things from it: `verdict`, `reason` and `correction`. It fails closed: a reply that is anything else (prose around the object, an unknown verdict, CORRECTED with no correction, a correction with more than a tool and an input, a number the ledger cannot hash such as `1e999` or a 64-bit id, nesting deeper than 64 levels, a correction with a `__proto__` member) or a request that fails is `FLAGGED`. The TypeScript critic reads a reply by the same rules; both test suites run the replies in `../spec/vectors/v0.1/critic-replies.json`. `max_tokens` defaults to 16000, a ceiling that leaves room for the thinking current models do before they answer; pass a lower one for a model whose output cap is smaller. The action's data is escaped before it goes into the prompt, so a tool's output cannot close the block it is quoted in.

`Map` holds every critic to the same rule, yours included: a critic that raises, returns something that is not a `CriticResult`, or returns a verdict the ledger cannot hash is recorded as `FLAGGED`, and the action is still recorded.

## Tool calls from the Anthropic SDK

`map.integrations.anthropic.wrap_tool_call(m, tool_use_block, registry)` runs the tool, records the call, and returns the `tool_result` block. It records what succeeded:

- A tool that raises is returned to the model as an error result and is **not** recorded. If it wrote something before it raised, the ledger does not show the call.
- An output the ledger cannot hash (`inf`, `nan`, an integer no double holds) raises `ValidationError` out of `wrap_tool_call` after the tool has run, and nothing is recorded.

If the tool has side effects, catch and record those cases yourself.

## Upgrading from 0.1.2

Ledgers written through `SQLiteLedgerStore`, `PostgresLedgerStore` or `to_jsonable` verify as before. Two kinds do not:

- **A plain dump.** If you saved entries with `model_dump()` or `model_dump_json()` and no `exclude_none`, 0.1.2 wrote `"output": null` and `"capturedState": null` for every entry that had neither, and read them back as absent. `null` is a value now, so drop those two before loading. Nothing 0.1.2 hashed held a `null` there, so this is exact:

  ```python
  def drop_unset_nulls(entry: dict) -> dict:
      action = {k: v for k, v in entry["action"].items() if not (k in ("output", "capturedState") and v is None)}
      return {**entry, "action": action}

  entries = [LedgerEntry.model_validate(drop_unset_nulls(e)) for e in stored]
  ```

- **A ledger whose action or critic verdict holds a float from 1e-9 up to 1e-4 in magnitude or from 2^53 up to 1e21, or an object with a key holding a character above U+FFFF next to a key holding one from U+E000 to U+FFFF.** 0.1.2 hashed these in a form RFC 8785 does not allow, so they never verified in TypeScript and no longer verify here. To check one against the rule that wrote it, use 0.1.2. Such a value in the state alone does not fail `verify_chain`, which checks the chain and not the snapshots. See the [CHANGELOG](../CHANGELOG.md).

## Verifying a ledger

```python
from map import verify_chain

chain = [e.model_dump(by_alias=True, exclude_none=True) for e in m.get_entries()]
assert verify_chain(chain) == {"valid": True}
```

The same works on a ledger another implementation wrote: `verify_chain(json.load(f)["entries"])`.

## Specification

The wire format, canonicalization rule (RFC 8785), hash inputs, and chain verification algorithm are defined in [`spec/SPEC.md`](../spec/SPEC.md). Implementation details (Pydantic models, the Anthropic SDK integration) are not part of the spec — they are this implementation's choices.
