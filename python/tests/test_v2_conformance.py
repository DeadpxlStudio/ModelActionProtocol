"""MAP v0.2 — fixture conformance (spec/fixtures/v0.2).

The fixtures are written by the TypeScript generator and frozen in the
repository. ``cases.json`` says, for each set of ledgers, what a verifier
must report. This implementation passes when it reads the same files and
reports the same things.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

pytest.importorskip("cryptography", reason='MAP v0.2 needs the "v2" extra')

from map.v2 import (  # noqa: E402
    MAX_TEXT_DEPTH,
    canonical,
    read_json,
    uncanonical,
    verify_workstream,
)


def _spec() -> Path:
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "spec"
        if (candidate / "fixtures" / "v0.2").is_dir():
            return candidate
    raise FileNotFoundError("spec/fixtures/v0.2 not found above the tests")


SPEC = _spec()
FIXTURES = SPEC / "fixtures" / "v0.2"


def read(name: str) -> Any:
    # From their bytes, by the reader the specification describes (§12.1).
    return read_json((FIXTURES / name).read_bytes())


CASES_FILE = read("cases.json")
CASES = CASES_FILE["cases"]
KEY_SET = read(CASES_FILE["keys"])


def where(finding: dict[str, Any]) -> str:
    sequence = finding.get("sequence")
    return f"{finding['check']}@{finding['ledger']}#{'-' if sequence is None else sequence}"


def placed(findings: list[dict[str, Any]]) -> list[str]:
    return sorted(where(finding) for finding in findings)


def test_has_the_cases_the_specification_names() -> None:
    assert [case["name"] for case in CASES] == [
        "workstream",
        "forged-handoff",
        "denied-handoff",
        "backdated-review",
        "without-keys",
        "without-hr",
    ]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_case(case: dict[str, Any]) -> None:
    keys = KEY_SET if case["keys"] else {"keys": []}
    result = verify_workstream([read(name) for name in case["ledgers"]], keys)
    expected = case["expect"]

    assert result["result"] == expected["result"]
    assert {ledger["ledger"]: ledger["result"] for ledger in result["ledgers"]} == expected[
        "ledgers"
    ]
    assert placed(result["failures"]) == placed(expected["failures"])
    assert placed(result["unchecked"]) == placed(expected["unchecked"])
    assert result["notSupplied"] == expected["notSupplied"]
    # §11: one finding for a ledger, a record and a check
    for findings in (result["failures"], result["unchecked"]):
        assert len({where(finding) for finding in findings}) == len(findings)
    if "roots" in expected:
        assert [
            {key: root[key] for key in ("ledger", "sequence", "signer", "to")}
            for root in result["roots"]
        ] == expected["roots"]
    if "handoffs" in expected:
        assert [
            {key: handoff[key] for key in ("from", "to", "state")} for handoff in result["handoffs"]
        ] == expected["handoffs"]
    if "unreviewed" in expected:
        assert [
            {key: action[key] for key in ("ledger", "sequence", "tool")}
            for action in result["unreviewed"]
        ] == expected["unreviewed"]
    if "untasked" in expected:
        assert [
            {key: action[key] for key in ("ledger", "sequence", "tool", "signer")}
            for action in result["untasked"]
        ] == expected["untasked"]


def test_one_changed_character_breaks_the_clean_workstream() -> None:
    case = CASES[0]
    ledgers = [(FIXTURES / name).read_text(encoding="utf-8") for name in case["ledgers"]]
    # 94000 is the amount of the budget transfer, shown in finance's ledger
    assert '"amount": 94000' in ledgers[1]
    changed = [ledgers[0], ledgers[1].replace('"amount": 94000', '"amount": 94001'), ledgers[2]]
    result = verify_workstream([json.loads(text) for text in changed], KEY_SET)
    assert result["result"] == "broken"
    assert all(f["check"] == "content" and f["ledger"] == "finance" for f in result["failures"])


# ─── Reading vectors (spec §12.1) ───────────────────────────────────────────
# spec/vectors/v0.2/reading.json is read by this suite and by
# src/__tests__/v2-conformance.test.ts. It pins what a reader makes of a file
# before any check runs: two verifiers agree about a ledger only if they
# first read the same value out of its bytes.

READING = json.loads((SPEC / "vectors" / "v0.2" / "reading.json").read_text(encoding="utf-8"))[
    "cases"
]


def joined(parts: Any) -> str:
    if isinstance(parts, str):
        return parts
    return "".join(
        part if isinstance(part, str) else part["repeat"] * part["times"] for part in parts
    )


def test_reading_vectors_hold_cases_of_each_kind() -> None:
    assert len(READING) >= 60
    assert sum(1 for case in READING if not case["read"]) >= 30
    assert sum(1 for case in READING if case["read"] and case["canonical"] is None) >= 8
    assert sum(1 for case in READING if "hex" in case) >= 8
    assert MAX_TEXT_DEPTH == 128


@pytest.mark.parametrize("case", READING, ids=[case["name"] for case in READING])
def test_reading_vector(case: dict[str, Any]) -> None:
    source: str | bytes = bytes.fromhex(case["hex"]) if "hex" in case else joined(case["text"])
    try:
        value = read_json(source)
        was_read = True
    except ValueError:
        # A file that is not read is refused with a ValueError and nothing else.
        was_read = False
    assert was_read == case["read"]
    if not case["read"]:
        return
    expected = None if case["canonical"] is None else joined(case["canonical"])
    assert (canonical(value) if uncanonical(value) is None else None) == expected
    # Text and the bytes of that text are one file.
    if isinstance(source, str):
        assert read_json(source.encode("utf-8")) == value
