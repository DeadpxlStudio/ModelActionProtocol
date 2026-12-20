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

from map.v2 import verify_workstream  # noqa: E402


def _fixtures() -> Path:
    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "spec" / "fixtures" / "v0.2"
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError("spec/fixtures/v0.2 not found above the tests")


FIXTURES = _fixtures()


def read(name: str) -> Any:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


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
