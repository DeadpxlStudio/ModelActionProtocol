"""Tests for the Ledger class (sync per DESIGN.md §2).

Covers: append, hash chaining, tamper detection, rollback, status
transitions, export. Mirrors the TS-side coverage in
``Open Source/src/__tests__/map.test.ts`` and ``persistence.test.ts``.
"""

from __future__ import annotations

import json
import warnings
from pathlib import Path
from typing import Any

import pytest

from map import (
    Action,
    ActionRecord,
    CriticResult,
    EntryNotFound,
    Ledger,
    LedgerEntry,
    LedgerSnapshots,
    MemoryStore,
    canonical_str,
    compute_entry_hash,
    state_hash,
    to_jsonable,
    verify_chain,
)


def _entry_dict(entry: Any) -> dict[str, Any]:
    return entry.model_dump(by_alias=True, exclude_none=True)


# ─── Append + hash chain ────────────────────────────────────────────────────


def test_append_chains_hashes_correctly() -> None:
    ledger = Ledger()
    state: dict[str, Any] = {"counter": 0}

    for i in range(3):
        before = state
        state = {"counter": i + 1}
        ledger.append(
            Action(tool="increment", input={"by": 1}, output={"ok": True}),
            before,
            state,
            CriticResult(verdict="PASS", reason="ok"),
        )

    entries = [_entry_dict(e) for e in ledger.get_entries()]
    assert verify_chain(entries) == {"valid": True}


def test_genesis_parent_hash_is_zeros() -> None:
    ledger = Ledger()
    ledger.append(
        Action(tool="x", input={}, output=None),
        None,
        None,
        CriticResult(verdict="PASS", reason="ok"),
    )
    entries = ledger.get_entries()
    assert entries[0].parentHash == "0" * 64


def test_each_entry_hash_matches_recomputation() -> None:
    ledger = Ledger()
    for i in range(5):
        ledger.append(
            Action(tool="step", input={"i": i}, output={"i": i}),
            {"step": i},
            {"step": i + 1},
            CriticResult(verdict="PASS", reason="ok"),
        )

    for e in ledger.get_entries():
        expected = compute_entry_hash(
            sequence=e.sequence,
            action=to_jsonable(e.action),
            state_before=e.stateBefore,
            state_after=e.stateAfter,
            parent_hash=e.parentHash,
            critic=to_jsonable(e.critic),
        )
        assert e.hash == expected


def test_action_record_alias_still_imports() -> None:
    """ActionRecord is the spec name; Action is the Python class. Keep both."""
    a = ActionRecord(tool="x", input={}, output=None)
    assert isinstance(a, Action)


# ─── Rollback ───────────────────────────────────────────────────────────────


def test_rollback_marks_entries_and_appends_rollback_record() -> None:
    ledger = Ledger()

    ledger.append(
        Action(tool="add", input={"id": 1}, output={"ok": True}),
        {"items": []},
        {"items": [1]},
        CriticResult(verdict="PASS", reason="ok"),
    )
    second = ledger.append(
        Action(tool="add", input={"id": 2}, output={"ok": True}),
        {"items": [1]},
        {"items": [1, 2]},
        CriticResult(verdict="PASS", reason="ok"),
    )

    result = ledger.rollback_to(second.id)
    assert result["entriesReverted"] == 1

    entries = ledger.get_entries()
    assert len(entries) == 3
    assert entries[1].status == "ROLLED_BACK"
    assert entries[2].action.tool == "ROLLBACK"
    assert entries[2].status == "ACTIVE"

    chain = [_entry_dict(e) for e in entries]
    assert verify_chain(chain) == {"valid": True}


def test_rollback_to_unknown_id_raises_entry_not_found() -> None:
    ledger = Ledger()
    with pytest.raises(EntryNotFound):
        ledger.rollback_to("does-not-exist")


# ─── Status semantics ───────────────────────────────────────────────────────


def test_committed_entries_excludes_rolled_back() -> None:
    ledger = Ledger()

    e1 = ledger.append(
        Action(tool="x", input={}, output=None),
        None,
        {},
        CriticResult(verdict="PASS", reason="ok"),
    )
    ledger.rollback_to(e1.id)

    committed = ledger.get_committed_entries()
    # The rollback record itself is ACTIVE; the original is ROLLED_BACK.
    assert all(e.action.tool == "ROLLBACK" for e in committed)


# ─── Stats and export ──────────────────────────────────────────────────────


def test_an_entry_holds_copies_of_what_it_was_given() -> None:
    ledger = Ledger()
    action = Action(tool="place_order", input={"items": ["a"]}, output={"status": "open"})
    critic = CriticResult(
        verdict="CORRECTED", reason="r", correction={"tool": "fix", "input": {"to": [1]}}
    )
    state = {"orders": 1}

    entry = ledger.append(action, state, state, critic)
    action.input["items"].append("b")
    action.output["status"] = "cancelled"
    assert critic.correction is not None
    critic.correction.input["to"].append(2)
    state["orders"] = 2

    assert entry.action.input == {"items": ["a"]}
    assert entry.action.output == {"status": "open"}
    assert entry.critic.correction is not None
    assert entry.critic.correction.input == {"to": [1]}
    assert entry.snapshots.before == {"orders": 1}
    assert verify_chain([_entry_dict(e) for e in ledger.get_entries()]) == {"valid": True}


def test_the_state_a_rollback_returns_is_a_copy() -> None:
    ledger = Ledger()
    critic = CriticResult(verdict="PASS", reason="ok")
    entry = ledger.append(Action(tool="t", input={}, output=None), {"notes": [1]}, {"notes": [1, 2]}, critic)

    state = ledger.rollback_to(entry.id)["state"]
    assert state == {"notes": [1]}
    # The caller adopts it as the live state and goes on working.
    state["notes"].append(42)

    snapshot = ledger.get_entries()[0].snapshots.before
    assert snapshot == {"notes": [1]}
    assert state_hash(snapshot) == entry.stateBefore


def test_a_copy_keeps_null_and_unset_apart() -> None:
    ledger = Ledger()
    critic = CriticResult(verdict="PASS", reason="ok")

    with_null = ledger.append(Action(tool="t", input={}, output=None), None, None, critic)
    without = ledger.append(Action(tool="t", input={}), None, None, critic)

    assert "output" in to_jsonable(with_null)["action"]
    assert "output" not in to_jsonable(without)["action"]
    assert verify_chain([_entry_dict(e) for e in ledger.get_entries()]) == {"valid": True}


def test_stats_count_corrections_and_flags() -> None:
    ledger = Ledger()

    ledger.append(
        Action(tool="x", input={}, output=None),
        None,
        None,
        CriticResult(verdict="PASS", reason="ok"),
    )
    ledger.append(
        Action(tool="y", input={}, output=None),
        None,
        None,
        CriticResult(
            verdict="CORRECTED",
            reason="auto-fixed",
            correction={"tool": "y", "input": {"fixed": True}},  # type: ignore[arg-type]
        ),
    )
    ledger.append(
        Action(tool="z", input={}, output=None),
        None,
        None,
        CriticResult(verdict="FLAGGED", reason="dangerous"),
    )

    stats = ledger.get_stats()
    assert stats.total == 3
    assert stats.corrections == 1
    assert stats.flags == 1


def test_export_envelope_shape() -> None:
    ledger = Ledger()
    ledger.append(
        Action(tool="x", input={}, output=None),
        None,
        None,
        CriticResult(verdict="PASS", reason="ok"),
    )
    export = ledger.export()
    assert export.protocol == "map"
    assert export.version == "0.1.0"
    assert len(export.entries) == 1


# ─── Cross-language: Python writes, chain verifies ─────────────────────────


def test_python_written_ledger_verifies_via_chain_logic() -> None:
    ledger = Ledger(MemoryStore())
    for i in range(4):
        ledger.append(
            Action(
                tool="step",
                input={"i": i, "name": f"item-{i}"},
                output={"ok": True, "id": i},
            ),
            {"counter": i},
            {"counter": i + 1},
            CriticResult(verdict="PASS", reason="ok"),
        )

    chain = [_entry_dict(e) for e in ledger.get_entries()]
    assert verify_chain(chain) == {"valid": True}

    # Round-trip through JSON to simulate cross-language transport.
    json_str = json.dumps(chain)
    reloaded = json.loads(json_str)
    assert verify_chain(reloaded) == {"valid": True}


# ─── Tamper detection ───────────────────────────────────────────────────────


def test_modifying_an_entry_breaks_subsequent_chain() -> None:
    ledger = Ledger()
    for i in range(3):
        ledger.append(
            Action(tool="x", input={"i": i}, output=None),
            {"v": i},
            {"v": i + 1},
            CriticResult(verdict="PASS", reason="ok"),
        )

    chain = [_entry_dict(e) for e in ledger.get_entries()]
    chain[1] = {**chain[1], "action": {**chain[1]["action"], "tool": "tampered"}}
    result = verify_chain(chain)
    assert result["valid"] is False
    assert result["corruptedAt"] == 1


# ─── State hash determinism ─────────────────────────────────────────────────


def test_state_hash_independent_of_dict_key_order() -> None:
    ledger1 = Ledger()
    ledger2 = Ledger()

    state_a = {"x": 1, "y": 2}
    state_b = {"y": 2, "x": 1}

    e1 = ledger1.append(
        Action(tool="x", input={}, output=None),
        None,
        state_a,
        CriticResult(verdict="PASS", reason="ok"),
    )
    e2 = ledger2.append(
        Action(tool="x", input={}, output=None),
        None,
        state_b,
        CriticResult(verdict="PASS", reason="ok"),
    )

    assert e1.stateAfter == e2.stateAfter
    assert e1.hash == e2.hash
    assert state_hash(state_a) == state_hash(state_b)



# ─── null is a value; absent is not (SPEC.md §4.6, §4.9, §5.1) ──────────────


def test_none_output_is_null_on_the_wire_and_an_unset_output_is_absent() -> None:
    explicit = Action(tool="t", input={}, output=None)
    unset = Action(tool="t", input={})

    assert canonical_str(to_jsonable(explicit)) == '{"input":{},"output":null,"tool":"t"}'
    assert canonical_str(to_jsonable(unset)) == '{"input":{},"tool":"t"}'
    # The same holds one level up, where a store or an export dumps the entry.
    assert Action(tool="t", input={}).model_copy(update={"output": None}).model_dump(
        by_alias=True, exclude_none=True
    ) == {"tool": "t", "input": {}, "output": None}


def test_optional_fields_that_are_not_any_json_value_are_still_left_out() -> None:
    action = Action(tool="t", input={}, output=1, reversalStrategy=None)
    assert to_jsonable(action) == {"tool": "t", "input": {}, "output": 1}
    critic = CriticResult(verdict="PASS", reason="ok", correction=None, cost=None)
    assert to_jsonable(critic) == {"verdict": "PASS", "reason": "ok"}


def test_null_output_null_captured_state_and_null_state_survive_an_export() -> None:
    ledger = Ledger()
    ledger.append(
        Action(tool="t", input={}, output=None, capturedState=None),
        None,
        None,
        CriticResult(verdict="PASS", reason="ok"),
    )
    entry = _entry_dict(ledger.get_entries()[0])

    assert entry["action"] == {"tool": "t", "input": {}, "output": None, "capturedState": None}
    assert entry["snapshots"] == {"before": None, "after": None}
    assert entry["stateBefore"] == state_hash(entry["snapshots"]["before"])
    assert verify_chain([entry]) == {"valid": True}
    # And once more through JSON and the models, as a store or a reader would.
    reread = _entry_dict(LedgerEntry.model_validate(json.loads(json.dumps(entry))))
    assert reread == entry
    assert verify_chain([reread]) == {"valid": True}


def test_entries_written_before_null_was_kept_still_verify() -> None:
    """0.1.2 dropped a ``None`` output and a ``None`` snapshot from what it stored.

    Such an entry has no ``output`` key and its hash was computed without one.
    Read back, the field is unset, so it is still left out and the hash holds.
    """
    action = {"tool": "t", "input": {}}
    critic = {"verdict": "PASS", "reason": "ok"}
    null_hash = state_hash(None)
    stored = {
        "id": "00000000-0000-4000-8000-000000000000",
        "sequence": 0,
        "timestamp": "2026-04-26T00:00:00.000Z",
        "action": action,
        "stateBefore": null_hash,
        "stateAfter": null_hash,
        "snapshots": {},
        "parentHash": "0" * 64,
        "hash": compute_entry_hash(0, action, null_hash, null_hash, "0" * 64, critic),
        "critic": critic,
        "status": "ACTIVE",
    }

    reread = _entry_dict(LedgerEntry.model_validate(stored))

    assert reread == stored
    assert verify_chain([reread]) == {"valid": True}


def test_snapshots_keep_null_on_one_side_only() -> None:
    assert LedgerSnapshots(before=None, after={"a": 1}).model_dump(exclude_none=True) == {
        "before": None,
        "after": {"a": 1},
    }
    assert LedgerSnapshots().model_dump(exclude_none=True) == {}


def test_serialization_schema_still_lists_the_fields() -> None:
    schema = LedgerEntry.model_json_schema(mode="serialization")["$defs"]
    assert set(schema["Action"]["properties"]) == {
        "tool",
        "input",
        "output",
        "reversalStrategy",
        "capturedState",
    }
    assert set(schema["LedgerSnapshots"]["properties"]) == {"before", "after"}


@pytest.mark.parametrize(
    "dump",
    [
        lambda e: e.model_dump(),
        lambda e: e.model_dump(mode="json"),
        lambda e: json.loads(e.model_dump_json()),
        lambda e: e.model_dump(by_alias=True),
        lambda e: e.model_dump(exclude_defaults=True),
        lambda e: e.model_dump(by_alias=True, exclude_none=True),
    ],
    ids=["plain", "json mode", "model_dump_json", "by_alias", "exclude_defaults", "wire"],
)
def test_every_dump_reads_back_to_the_same_ledger(dump: Any) -> None:
    """A dump is re-readable whatever its options: unset stays unset, null stays null.

    A plain ``model_dump()`` used to write ``None`` for an output that was
    never set. Read back, that ``None`` was taken for an explicit ``null``,
    and the entry no longer matched its hash.
    """
    ledger = Ledger()
    ledger.append(Action(tool="unset", input={"a": 1}), {"n": 1}, {"n": 2}, CriticResult(verdict="PASS", reason="ok"))
    ledger.append(Action(tool="null", input={}, output=None, capturedState=None), None, {"n": 3}, CriticResult(verdict="PASS", reason="ok"))
    ledger.append(Action(tool="value", input={}, output={"ok": True}), {"n": 3}, None, CriticResult(verdict="PASS", reason="ok"))

    reread = [LedgerEntry.model_validate(dump(e)) for e in ledger.get_entries()]
    wire = [e.model_dump(by_alias=True, exclude_none=True) for e in reread]

    assert verify_chain(wire) == {"valid": True}
    assert "output" not in wire[0]["action"]
    assert wire[1]["action"]["output"] is None and wire[1]["action"]["capturedState"] is None
    assert wire[1]["snapshots"] == {"before": None, "after": {"n": 3}}
    assert wire[2]["snapshots"] == {"before": {"n": 3}, "after": None}
    assert canonical_str(wire) == canonical_str(
        [e.model_dump(by_alias=True, exclude_none=True) for e in ledger.get_entries()]
    )


def test_the_four_any_json_fields_have_no_alias() -> None:
    """The serializer that keeps their nulls addresses them by field name."""
    for model, names in ((Action, ("output", "capturedState")), (LedgerSnapshots, ("before", "after"))):
        for name in names:
            field = model.model_fields[name]
            assert field.alias is None and field.serialization_alias is None


# ─── Upgrading from 0.1.2 ───────────────────────────────────────────────────

#: Three entries written by the released 0.1.2 and dumped with a plain
#: ``model_dump_json()``: one with no output, one with an output, one whose
#: output was passed as ``None``. The file says how it was made.
PLAIN_DUMP_0_1_2 = Path(__file__).parent / "fixtures" / "python-0.1.2" / "plain-dump.json"


def _drop_unset_nulls(entry: dict[str, Any]) -> dict[str, Any]:
    """The upgrade step CHANGELOG.md gives for a plain dump written by 0.1.2 or earlier."""
    action = {
        key: value
        for key, value in entry["action"].items()
        if not (key in ("output", "capturedState") and value is None)
    }
    return {**entry, "action": action}


def test_a_plain_dump_written_by_0_1_2_verifies_once_its_unset_nulls_are_dropped() -> None:
    """0.1.2 hashed no ``null`` output, and its plain dump wrote one for every entry.

    0.1.2 read that ``null`` back as "no output" and the ledger verified.
    Here ``null`` is a value and is hashed as one, so the same file reports
    corruption at its first entry. Nothing 0.1.2 hashed held a ``null`` in
    these two fields, so dropping them is exact, not a guess. Ledgers 0.1.2
    wrote through its stores or ``Ledger.export()`` never held them.
    """
    stored = json.loads(PLAIN_DUMP_0_1_2.read_text())["entries"]
    assert [e["action"]["output"] for e in stored] == [None, {"ok": True}, None]

    as_stored = [_entry_dict(LedgerEntry.model_validate(e)) for e in stored]
    assert verify_chain(as_stored) == {"valid": False, "corruptedAt": 0}

    upgraded = [_entry_dict(LedgerEntry.model_validate(_drop_unset_nulls(e))) for e in stored]
    assert verify_chain(upgraded) == {"valid": True}
    assert ["output" in e["action"] for e in upgraded] == [False, True, False]


# ─── Models built without validation ────────────────────────────────────────


def test_a_model_built_without_validation_still_dumps() -> None:
    """``model_construct`` and ``model_copy(update=...)`` can leave a dict where a model belongs.

    Pydantic dumps such a field as it finds it (and warns). The serializer
    that keeps set and unset apart has to let it through: a dict has no
    record of what was set.
    """
    ledger = Ledger()
    ledger.append(
        Action(tool="t", input={"a": 1}, output=None),
        {"s": 1},
        {"s": 2},
        CriticResult(verdict="PASS", reason="ok"),
    )
    entry = ledger.get_entries()[0]
    plain = entry.model_dump()

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        built = LedgerEntry.model_construct(**plain).model_dump()
        copied = entry.model_copy(update={"action": plain["action"], "snapshots": plain["snapshots"]}).model_dump()
        bare = Action.model_construct(tool="t", input={"a": 1}, output=None).model_dump()

    assert built["action"] == plain["action"]
    assert built["snapshots"] == plain["snapshots"]
    assert copied["action"] == plain["action"]
    # Set to None stays; never set (capturedState) is still left out.
    assert bare == {"tool": "t", "input": {"a": 1}, "output": None, "reversalStrategy": None}
