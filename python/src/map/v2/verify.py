"""MAP v0.2 — verification (spec/SPEC-v0.2-draft.md §8–§11).

Three results, never two:

    verified      every check that applies was run, and all passed
    broken        at least one check failed
    inconclusive  nothing failed, and at least one check could not be run

A verifier that cannot check something says so. It never rounds "could not
check" up to verified or down to broken.

Results are plain dicts with the member names the specification and the
TypeScript reference use, so that the two can be compared as JSON.
"""

from __future__ import annotations

from typing import Any

from .record import (
    GENESIS_HASH,
    canonical,
    digest,
    key_set_problems,
    record_problems,
    shape_problems,
    uncanonical,
)
from .sign import verify_detached

Finding = dict[str, Any]
Entry = dict[str, Any]
Record = dict[str, Any]


def _short(value: str) -> str:
    return f"{value[:12]}…"


def _article(kind: str) -> str:
    return f"{'an' if kind[0] in 'AEIOU' else 'a'} {kind}"


def _finding(ledger: str, check: str, message: str, sequence: int | None = None) -> Finding:
    finding: Finding = {"ledger": ledger}
    if sequence is not None:
        finding["sequence"] = int(sequence)
    finding["check"] = check
    finding["message"] = message
    return finding


def _key_index(keys: Any) -> dict[str, Any]:
    problems = key_set_problems(keys)
    if problems:
        raise ValueError(f"MAP: the key set is malformed: {problems[0]}")
    index: dict[str, Any] = {}
    for row in keys["keys"]:
        seen = index.get(row["kid"])
        if seen is not None and (
            seen["jwk"]["x"] != row["jwk"]["x"]
            or seen["actor"]["id"] != row["actor"]["id"]
            or seen["actor"]["type"] != row["actor"]["type"]
        ):
            raise ValueError(f"MAP: the key set has two different rows for kid {row['kid']}")
        index[row["kid"]] = row
    return index


def _check_signature(record: Record, keys: dict[str, Any]) -> tuple[str, str | None]:
    """§8, check 6 — the signature, and the key's binding to the actor."""
    actor = record["entry"]["actor"]
    row = keys.get(actor["kid"])
    if row is None:
        return "unchecked", f"key {actor['kid']} ({actor['id']}) is not in the key set"
    if row["actor"]["id"] != actor["id"] or row["actor"]["type"] != actor["type"]:
        return (
            "failed",
            f"key {actor['kid']} is bound to {row['actor']['type']} {row['actor']['id']}, "
            f"but the entry says {actor['type']} {actor['id']}",
        )
    ok, reason = verify_detached(
        record["sig"], canonical(record["entry"]), row["jwk"], actor["kid"]
    )
    return ("verified", None) if ok else ("failed", reason)


def _citations(entry: Entry) -> list[tuple[str, str, bool]]:
    """The entry hashes an entry cites, as (field, hash, must be local) (§3.6)."""
    cited: list[tuple[str, str, bool]] = []
    intent = entry.get("intent") or {}
    body = entry["body"]
    if "taskRef" in intent:
        cited.append(("intent.taskRef", intent["taskRef"], False))
    if "grantRef" in intent:
        cited.append(("intent.grantRef", intent["grantRef"], True))
    kind = entry["kind"]
    if kind == "ACTION":
        if "corrects" in body:
            cited.append(("body.corrects", body["corrects"], True))
    elif kind == "ACCEPT":
        cited.append(("body.accepts", body["accepts"], False))
    elif kind == "RETURN":
        cited.append(("body.handoff", body["handoff"], False))
    elif kind == "APPROVAL":
        cited.append(("body.subject", body["subject"], True))
    elif kind == "REVIEW":
        cited.append(("body.toHash", body["toHash"], True))
    elif kind == "ROLLBACK":
        cited.append(("body.target", body["target"], True))
        for i, row in enumerate(body["reversed"]):
            cited.append((f"body.reversed[{i}].entry", row["entry"], True))
        if "failed" in body:
            cited.append(("body.failed.entry", body["failed"]["entry"], True))
    return cited


class _Pass:
    """One ledger, after the checks of §8."""

    def __init__(self, ledger_id: str) -> None:
        self.result: dict[str, Any] = {
            "ledger": ledger_id,
            "result": "verified",
            "records": 0,
            "closed": False,
            "failures": [],
            "unchecked": [],
        }
        # Well-formed records by hash: (record, index, signature status).
        self.by_hash: dict[str, tuple[Record, int, str]] = {}
        # Well-formed records in order; None where a record was malformed.
        self.ordered: list[tuple[Record, int, str] | None] = []
        # Copies of other ledgers' records carried in content.cited, by hash.
        self.carried: dict[str, tuple[Record, str]] = {}

    @property
    def ledger(self) -> str:
        return str(self.result["ledger"])

    def fail(self, check: str, message: str, sequence: int | None = None) -> None:
        self.result["failures"].append(_finding(self.ledger, check, message, sequence))

    def skip(self, check: str, message: str, sequence: int | None = None) -> None:
        self.result["unchecked"].append(_finding(self.ledger, check, message, sequence))


def _pass_ledger(exported: Any, keys: dict[str, Any], fallback_id: str) -> _Pass:
    envelope = exported if isinstance(exported, dict) else {}
    named = envelope.get("ledger")
    ledger_id = named if isinstance(named, str) and len(named) > 0 else fallback_id
    run = _Pass(ledger_id)

    if envelope.get("protocol") != "map":
        run.fail("envelope", f'protocol is {envelope.get("protocol")!r}, not "map"')
    version = envelope.get("version")
    if not (isinstance(version, str) and version.startswith("0.2.")):
        run.fail("envelope", f"version is {version!r}, not 0.2.x")
    if not (isinstance(named, str) and len(named) > 0):
        run.fail("envelope", "the export names no ledger")
    records = envelope.get("records")
    if not isinstance(records, list):
        run.fail("envelope", "the export has no records array")
        run.result["result"] = "broken"
        return run

    run.result["records"] = len(records)
    previous_hash: str | None = GENESIS_HASH
    previous_time: str | None = None
    closed_at: int | None = None

    for i, raw in enumerate(records):
        raw_hash = raw.get("hash") if isinstance(raw, dict) else None

        # 1. Shape
        problems = shape_problems(raw.get("entry") if isinstance(raw, dict) else None)
        if not problems:
            problems = record_problems(raw)
        if problems:
            for problem in problems:
                run.fail("lineage" if problem.startswith("lineage") else "shape", problem, i)
            run.ordered.append(None)
            # A malformed record still occupies its place in the chain.
            previous_hash = raw_hash if isinstance(raw_hash, str) else None
            previous_time = None
            continue
        record: Record = raw
        entry: Entry = record["entry"]

        # 2. Ledger id
        if entry["ledger"] != ledger_id:
            run.fail("ledger", f"entry belongs to ledger {entry['ledger']}", i)
        # 3. Sequence
        if entry["sequence"] != i:
            run.fail("sequence", f"sequence is {entry['sequence']} at position {i}", i)
        # 4. Chain
        if previous_hash is None:
            run.skip(
                "chain", "the previous record is malformed, so the link to it was not checked", i
            )
        elif entry["parentHash"] != previous_hash:
            run.fail(
                "chain",
                "the first entry's parentHash is not 64 zeros"
                if i == 0
                else "parentHash is not the previous record's hash",
                i,
            )
        # 5. Hash
        if record["hash"] != digest(entry):
            run.fail("hash", "hash is not the digest of the entry", i)

        # 6. Signature
        status, message = _check_signature(record, keys)
        if status == "failed":
            run.fail("signature", str(message), i)
        if status == "unchecked":
            run.skip("signature", str(message), i)

        # 7. Content
        content = record.get("content") or {}
        for key, value in (content.get("values") or {}).items():
            if uncanonical(value) is not None or digest(value) != key:
                run.fail(
                    "content",
                    f"content.values[{_short(key)}] is not the value that digest names",
                    i,
                )
        for copy in content.get("cited") or []:
            if shape_problems(copy["entry"]) or copy["hash"] != digest(copy["entry"]):
                run.fail(
                    "content",
                    f"carries a copy of {_short(copy['hash'])} that is malformed or does not match its hash",
                    i,
                )
                continue
            copy_status, copy_message = _check_signature(copy, keys)
            if copy_status == "failed":
                run.fail(
                    "content",
                    f"carries a copy of {_short(copy['hash'])} whose signature fails: {copy_message}",
                    i,
                )
                continue
            if copy_status == "unchecked":
                run.skip(
                    "content",
                    f"carries a copy of {_short(copy['hash'])} whose signature was not checked: {copy_message}",
                    i,
                )
            run.carried[copy["hash"]] = (copy, copy_status)

        # 8. Time
        if previous_time is not None and entry["timestamp"] < previous_time:
            run.fail(
                "time",
                f"timestamp {entry['timestamp']} is earlier than the previous entry's {previous_time}",
                i,
            )

        # 9. Citations
        rows = entry.get("refs") or []
        for field, cited_hash, local in _citations(entry):
            if cited_hash in run.by_hash:
                continue
            if local:
                run.fail("citations", f"{field} does not name an earlier entry of this ledger", i)
            elif not any(
                row["entryHash"] == cited_hash and row["ledger"] != ledger_id for row in rows
            ):
                run.fail(
                    "citations",
                    f"{field} names an entry that is neither earlier in this ledger nor located by refs",
                    i,
                )
        _check_local_kinds(entry, i, run)

        # 10. Closure
        if closed_at is not None:
            run.fail("closure", f"follows the closing HEAD at {closed_at}", i)
        if entry["kind"] == "HEAD" and entry["body"].get("final") is True and closed_at is None:
            closed_at = i

        checked = (record, i, status)
        run.ordered.append(checked)
        run.by_hash.setdefault(record["hash"], checked)
        previous_hash = record["hash"]
        previous_time = entry["timestamp"]

    run.result["closed"] = closed_at is not None and closed_at == len(records) - 1
    return run


def _check_local_kinds(entry: Entry, i: int, run: _Pass) -> None:
    """§3.6 — what a same-ledger citation must point at."""

    def at(cited_hash: str) -> Entry | None:
        found = run.by_hash.get(cited_hash)
        return None if found is None else found[0]["entry"]

    intent = entry.get("intent") or {}
    body = entry["body"]
    grant = at(intent["grantRef"]) if "grantRef" in intent else None
    if grant is not None and grant["kind"] != "APPROVAL":
        run.fail(
            "citations", f"intent.grantRef names {_article(grant['kind'])}, not an APPROVAL", i
        )

    kind = entry["kind"]
    if kind == "ACTION":
        corrected = at(body["corrects"]) if "corrects" in body else None
        if corrected is not None and corrected["kind"] != "ACTION":
            run.fail(
                "citations", f"body.corrects names {_article(corrected['kind'])}, not an ACTION", i
            )
    elif kind == "APPROVAL":
        subject = at(body["subject"])
        if subject is not None and not (
            subject["kind"] == "ACTION" and subject["body"]["outcome"] == "held"
        ):
            run.fail("citations", "body.subject does not name a held ACTION", i)
    elif kind == "REVIEW":
        to = int(body["to"])
        last = run.ordered[to] if to < len(run.ordered) else None
        if to >= i:
            run.fail("citations", f"reviews through entry {to}, which is not before the review", i)
        elif last is None or last[0]["hash"] != body["toHash"]:
            run.fail("citations", f"body.toHash is not the hash of entry {to}", i)
    elif kind == "ROLLBACK":
        rows = [row["entry"] for row in body["reversed"]]
        if "failed" in body:
            rows.append(body["failed"]["entry"])
        for cited_hash in rows:
            reversed_entry = at(cited_hash)
            if reversed_entry is not None and reversed_entry["kind"] != "ACTION":
                run.fail(
                    "citations",
                    f"a rollback reverses actions, and {_short(cited_hash)} is {_article(reversed_entry['kind'])}",
                    i,
                )


def _merged(findings: list[Finding]) -> list[Finding]:
    """§11 — one finding for a ledger, a record and a check."""
    by_place: dict[tuple[Any, ...], tuple[Finding, list[str]]] = {}
    for finding in findings:
        key = (finding["ledger"], finding.get("sequence"), finding["check"])
        if key not in by_place:
            by_place[key] = (dict(finding), [finding["message"]])
        elif finding["message"] not in by_place[key][1]:
            by_place[key][1].append(finding["message"])
    return [{**finding, "message": "; ".join(messages)} for finding, messages in by_place.values()]


def _verdict(failures: list[Finding], unchecked: list[Finding]) -> str:
    return "broken" if failures else "inconclusive" if unchecked else "verified"


def _settle(result: dict[str, Any]) -> None:
    result["failures"] = _merged(result["failures"])
    result["unchecked"] = _merged(result["unchecked"])
    result["result"] = _verdict(result["failures"], result["unchecked"])


def verify_ledger(exported: Any, keys: Any) -> dict[str, Any]:
    """§8 — verify one ledger on its own.

    The rules that span ledgers, and the rules about handoffs, scope and human
    decisions, are in ``verify_workstream``, which also takes a single ledger.
    """
    run = _pass_ledger(exported, _key_index(keys), "(unnamed)")
    _settle(run.result)
    return run.result


def verify_workstream(exports: list[Any], keys: Any) -> dict[str, Any]:
    """§8 and §9 — verify a set of ledgers together.

    Each ledger on its own, then the handoffs between them, lineage and
    scope, and human decisions.
    """
    index = _key_index(keys)
    passes = [
        _pass_ledger(exported, index, f"(unnamed {n + 1})") for n, exported in enumerate(exports)
    ]

    by_id: dict[str, _Pass] = {}
    for run in passes:
        if run.ledger in by_id:
            run.fail("ledger", "two ledgers with this id were supplied")
        else:
            by_id[run.ledger] = run

    result: dict[str, Any] = {
        "result": "verified",
        "ledgers": [run.result for run in passes],
        "failures": [],
        "unchecked": [],
        "roots": [],
        "handoffs": [],
        "unreviewed": [],
        "untasked": [],
        "notSupplied": [],
        "signers": [],
    }
    not_supplied: set[str] = set()
    accepted: dict[str, str] = {}  # handoff hash → a ledger that holds its ACCEPT
    # Where each handoff was taken up and where it was declined, in every
    # ledger, as (ledger, sequence) (§9.1 rules 1 and 2).
    taken_up: dict[str, list[tuple[str, int]]] = {}
    declined: dict[str, list[tuple[str, int]]] = {}
    returned: dict[str, str] = {}  # handoff hash → the status it was returned with
    closed: set[str] = set()  # handoff hashes whose result was accepted

    def copy_of(cited_hash: str) -> tuple[Record, str, str] | None:
        """A copy some supplied ledger carries: (record, signature status, carrier)."""
        for other in by_id.values():
            found = other.carried.get(cited_hash)
            if found is not None:
                return found[0], found[1], other.ledger
        return None

    for run in by_id.values():
        ledger_id = run.ledger

        def fail(
            check: str, message: str, sequence: int, ledger: str | None = None, run: _Pass = run
        ) -> None:
            target = by_id.get(ledger, run) if ledger is not None else run
            target.result["failures"].append(
                _finding(ledger or run.ledger, check, message, sequence)
            )

        def missing(
            cited_hash: str,
            row: dict[str, Any],
            citing: tuple[Record, int, str],
            what: str,
            run: _Pass = run,
            fail: Any = fail,
        ) -> Entry | None:
            """§9.2 — a record row["ledger"] should hold and does not.

            Whoever cites it carries the proof: with a copy the other actor
            signed, the break is that ledger's; without one, it is the citing
            ledger's.
            """
            copy = copy_of(cited_hash)
            signed_by_another = (
                copy is not None
                and copy[0]["entry"]["ledger"] == row["ledger"]
                and copy[0]["entry"]["actor"]["id"] != citing[0]["entry"]["actor"]["id"]
            )
            if copy is not None and signed_by_another and copy[1] == "verified":
                copied = copy[0]["entry"]
                fail(
                    "cited-entry",
                    f"does not hold entry {_short(cited_hash)}, which {copied['actor']['id']} signed as "
                    f"record {copied['sequence']} of this ledger and ledger {copy[2]} carries",
                    copied["sequence"],
                    row["ledger"],
                )
                return copied  # type: ignore[no-any-return]
            if copy is not None and signed_by_another and copy[1] == "unchecked":
                run.skip(
                    "cited-entry",
                    f"{what} {_short(cited_hash)}, which ledger {row['ledger']} does not hold; the copy "
                    f"carried in ledger {copy[2]} is signed by a key that is not in the key set",
                    citing[1],
                )
                return copy[0]["entry"]  # type: ignore[no-any-return]
            fail(
                "cited-entry",
                f"{what} {_short(cited_hash)}, which ledger {row['ledger']} does not hold and nobody can produce",
                citing[1],
            )
            return None

        located: dict[tuple[int, str, str], Entry | None] = {}

        def locate(
            row: dict[str, Any],
            citing: tuple[Record, int, str],
            field: str,
            run: _Pass = run,
            fail: Any = fail,
            missing: Any = missing,
            located: Any = located,
        ) -> Entry | None:
            """§9.2 — one refs row: the entry it names and the head it records."""
            key = (citing[1], row["ledger"], row["entryHash"])
            if key in located:
                return located[key]  # type: ignore[no-any-return]

            entry: Entry | None
            home = by_id.get(row["ledger"])
            if home is None:
                not_supplied.add(row["ledger"])
                copy = copy_of(row["entryHash"])
                entry = None
                if copy is None:
                    run.skip(
                        "cited-entry",
                        f"{field} names {_short(row['entryHash'])} in ledger {row['ledger']}, which was not supplied",
                        citing[1],
                    )
                elif copy[0]["entry"]["ledger"] != row["ledger"]:
                    # The row and the signed copy disagree about where the entry
                    # lives, and the copy is the one that is signed.
                    fail(
                        "cited-entry",
                        f"{field} places {_short(row['entryHash'])} in ledger {row['ledger']}; the copy it travels with belongs to ledger {copy[0]['entry']['ledger']}",
                        citing[1],
                    )
                else:
                    entry = copy[0]["entry"]
            else:
                there = home.by_hash.get(row["entryHash"])
                entry = (
                    there[0]["entry"]
                    if there is not None
                    else missing(row["entryHash"], row, citing, f"{field} names")
                )
                head_hash = row.get("head")
                if head_hash is not None and head_hash != row["entryHash"]:
                    head = home.by_hash.get(head_hash)
                    if head is None:
                        missing(
                            head_hash, row, citing, f"records as a head of ledger {row['ledger']}"
                        )
                    elif there is not None and head[1] < there[1]:
                        fail(
                            "cited-entry",
                            f"records a head of ledger {row['ledger']} that comes before {_short(row['entryHash'])}, the entry it cites there",
                            citing[1],
                        )
            located[key] = entry
            return entry

        def resolve(
            cited_hash: str,
            citing: tuple[Record, int, str],
            field: str,
            run: _Pass = run,
            locate: Any = locate,
        ) -> Entry | None:
            """§9.2 — the entry a hash names: earlier here, in another ledger, or in a carried copy."""
            here = run.by_hash.get(cited_hash)
            if here is not None and here[1] < citing[1]:
                return here[0]["entry"]  # type: ignore[no-any-return]
            for row in citing[0]["entry"].get("refs") or []:
                if row["entryHash"] == cited_hash and row["ledger"] != run.ledger:
                    return locate(row, citing, field)  # type: ignore[no-any-return]
            return None  # §8 check 9 has already failed this

        accepted_here: dict[str, int] = {}
        returned_here: dict[str, int] = {}
        spent_approvals: set[str] = set()
        # Review coverage as a tally of ranges: +1 where a reviewed range
        # starts, −1 after it ends.
        covered = [0] * (len(run.ordered) + 1)
        unavailable_tasks: dict[str, int] = {}

        for checked in run.ordered:
            if checked is None:
                continue
            record, i, signature = checked
            entry = record["entry"]
            body = entry["body"]
            kind = entry["kind"]
            intent = entry.get("intent") or {}
            task_ref = intent.get("taskRef")
            actor = entry["actor"]

            # ── the task this entry works under (§9.1, §9.3) ─────────────────
            task: Entry | None = None
            if task_ref is None:
                if entry["lineage"] != [actor["id"]]:
                    fail("lineage", "an entry under no task has a lineage of itself alone", i)
            else:
                named = resolve(task_ref, checked, "intent.taskRef")
                if named is None:
                    unavailable_tasks[task_ref] = unavailable_tasks.get(task_ref, 0) + 1
                elif named["kind"] != "HANDOFF":
                    fail(
                        "handoff",
                        f"intent.taskRef names {_article(named['kind'])}, not a HANDOFF",
                        i,
                    )
                else:
                    task = named
                    to = task["body"]["to"]
                    if to["id"] != actor["id"] or ("kid" in to and to["kid"] != actor["kid"]):
                        fail("handoff", f"works under a handoff addressed to {to['id']}", i)
                    if entry["lineage"] != [*task["lineage"], actor["id"]]:
                        fail(
                            "lineage",
                            f"lineage is not the handoff's ({' → '.join(task['lineage'])}) followed by {actor['id']}",
                            i,
                        )
                    # §9.1 rule 5 — two claims compared; an expired task can still be handed back
                    expires = task["body"].get("expires")
                    if expires is not None and kind != "RETURN" and entry["timestamp"] > expires:
                        fail(
                            "handoff",
                            f"is dated {entry['timestamp']}, after the handoff expired at {expires}",
                            i,
                        )

                    is_accept = kind == "ACCEPT" and body["as"] == "task"
                    is_return = kind == "RETURN"
                    if is_accept:
                        if task_ref in accepted_here:
                            fail("handoff", "accepts a handoff it has already accepted", i)
                        elif task_ref in returned_here:
                            fail("handoff", "accepts a handoff it has already handed back", i)
                        else:
                            accepted_here[task_ref] = i
                        taken_up.setdefault(task_ref, []).append((ledger_id, i))
                        accepted.setdefault(task_ref, ledger_id)
                    elif is_return:
                        if task_ref in returned_here:
                            fail("handoff", "returns a handoff it has already returned", i)
                        elif body["status"] == "declined" and task_ref in accepted_here:
                            fail("handoff", "declines a handoff it accepted", i)
                        elif body["status"] != "declined" and task_ref not in accepted_here:
                            fail("handoff", "returns a handoff it never accepted", i)
                        returned_here.setdefault(task_ref, i)
                        if body["status"] == "declined":
                            declined.setdefault(task_ref, []).append((ledger_id, i))
                        returned[task_ref] = body["status"]
                    else:
                        if task_ref not in accepted_here:
                            fail("handoff", "works under a handoff it has not accepted", i)
                        elif task_ref in returned_here:
                            fail("handoff", "works under a handoff it has already returned", i)

                    scope = task["body"]["scope"]
                    if kind == "ACTION" and body["tool"] not in scope:
                        fail(
                            "scope", f'tool "{body["tool"]}" is outside the scope it was handed', i
                        )
                    if kind == "HANDOFF":
                        widened = [tool for tool in body["scope"] if tool not in scope]
                        if widened:
                            fail(
                                "scope",
                                "passes on "
                                + ", ".join(f'"{tool}"' for tool in widened)
                                + ", which it was not handed",
                                i,
                            )
                        dropped = [
                            tool
                            for tool in task["body"].get("approval", [])
                            if tool in body["scope"] and tool not in body.get("approval", [])
                        ]
                        if dropped:
                            fail(
                                "scope",
                                "passes on "
                                + ", ".join(f'"{tool}"' for tool in dropped)
                                + " without the approval it came with",
                                i,
                            )
                        if expires is not None and (
                            "expires" not in body or body["expires"] > expires
                        ):
                            fail(
                                "scope",
                                f"passes the task on for longer than it was handed it (until {expires})",
                                i,
                            )

            # ── per kind ─────────────────────────────────────────────────────
            if kind == "HANDOFF":
                if task_ref is None:
                    result["roots"].append(
                        {
                            "ledger": ledger_id,
                            "sequence": i,
                            "hash": record["hash"],
                            "signer": actor["id"],
                            "to": body["to"]["id"],
                        }
                    )
                result["handoffs"].append(
                    {
                        "ledger": ledger_id,
                        "sequence": i,
                        "hash": record["hash"],
                        "from": actor["id"],
                        "to": body["to"]["id"],
                        "state": "offered",
                    }
                )

            if kind == "ACCEPT" and body["as"] == "result":
                answer = resolve(body["accepts"], checked, "body.accepts")
                if answer is not None and answer["kind"] != "RETURN":
                    fail(
                        "handoff",
                        f"accepts {_article(answer['kind'])} as a result; a result is a RETURN",
                        i,
                    )
                elif answer is not None:
                    own = run.by_hash.get(answer["body"]["handoff"])
                    handoff = own[0]["entry"] if own is not None and own[1] < i else None
                    if (
                        handoff is None
                        or handoff["kind"] != "HANDOFF"
                        or handoff["actor"]["id"] != actor["id"]
                    ):
                        fail(
                            "handoff",
                            "accepts a result for a handoff this actor did not make in this ledger",
                            i,
                        )
                    else:
                        if handoff["body"]["to"]["id"] != answer["actor"]["id"]:
                            fail(
                                "handoff",
                                f"accepts a result signed by {answer['actor']['id']}; the handoff was addressed to {handoff['body']['to']['id']}",
                                i,
                            )
                        if (handoff.get("intent") or {}).get("taskRef") != task_ref or handoff[
                            "lineage"
                        ] != entry["lineage"]:
                            fail(
                                "handoff",
                                "taking delivery belongs to the task, and carries the lineage, of the handoff it closes",
                                i,
                            )
                        closed.add(answer["body"]["handoff"])

            # ── §3.6 — a row no member cites is a witness, and is checked all the same ──
            for row in entry.get("refs") or []:
                if row["ledger"] != ledger_id:
                    locate(row, checked, "refs")

            # §4.6 — a review covers the range it names only if it could have
            # seen it: the range ends before the review, at the record toHash names.
            if kind == "REVIEW" and signature == "verified":
                to = int(body["to"])
                last = run.ordered[to] if to < i else None
                if last is not None and last[0]["hash"] == body["toHash"]:
                    covered[int(body["from"])] += 1
                    covered[to + 1] -= 1

            # ── §9.4 — an action that needs approval ─────────────────────────
            if kind == "ACTION" and body["outcome"] != "held":
                needs = (body.get("reversal") or {}).get("strategy") == "ESCALATE" or (
                    task is not None and body["tool"] in task["body"].get("approval", [])
                )
                if needs:
                    grant = run.by_hash.get(intent["grantRef"]) if "grantRef" in intent else None
                    approval = grant[0]["entry"] if grant is not None else None
                    if (
                        grant is None
                        or approval is None
                        or approval["kind"] != "APPROVAL"
                        or grant[1] >= i
                    ):
                        fail(
                            "approval", f'"{body["tool"]}" needs a human approval and names none', i
                        )
                    else:
                        found = run.by_hash.get(approval["body"]["subject"])
                        subject = found[0]["entry"] if found is not None else None
                        if approval["body"]["decision"] != "approved":
                            fail(
                                "approval",
                                f'"{body["tool"]}" ran on an approval that was {approval["body"]["decision"]}',
                                i,
                            )
                        elif (
                            subject is None
                            or subject["kind"] != "ACTION"
                            or subject["body"]["outcome"] != "held"
                            or subject["actor"]["id"] != actor["id"]
                            or subject["body"]["tool"] != body["tool"]
                            or subject["body"]["input"] != body["input"]
                            or (subject.get("intent") or {}).get("taskRef") != task_ref
                        ):
                            fail(
                                "approval",
                                "the approval it names was given for a different action",
                                i,
                            )
                        elif grant[0]["hash"] in spent_approvals:
                            fail("approval", "the approval it names has already been used", i)
                        elif grant[2] == "unchecked":
                            run.skip(
                                "approval",
                                "the approval it names is signed by a key that is not in the key set",
                                i,
                            )
                        spent_approvals.add(grant[0]["hash"])

        for task_ref, count in unavailable_tasks.items():
            # resolve() has already said why; say what was lost.
            run.skip(
                "scope",
                f"{count} {'entry works' if count == 1 else 'entries work'} under handoff {_short(task_ref)}, which is "
                f"not available: lineage, scope and approval were not checked for {'it' if count == 1 else 'them'}",
            )

        reviews = 0  # how many verified reviews cover the record at hand
        for n, checked in enumerate(run.ordered):
            reviews += covered[n]
            if checked is None:
                continue
            record = checked[0]
            entry = record["entry"]
            if entry["kind"] != "ACTION" or entry["body"]["outcome"] == "held":
                continue
            if reviews == 0:
                result["unreviewed"].append(
                    {
                        "ledger": ledger_id,
                        "sequence": n,
                        "hash": record["hash"],
                        "tool": entry["body"]["tool"],
                    }
                )
            if "taskRef" not in (entry.get("intent") or {}):
                result["untasked"].append(
                    {
                        "ledger": ledger_id,
                        "sequence": n,
                        "hash": record["hash"],
                        "tool": entry["body"]["tool"],
                        "signer": entry["actor"]["id"],
                    }
                )

    # ── §9.1 rules 1 and 2, across ledgers ───────────────────────────────────
    # A task is taken up once, in one ledger, and a task that was declined was
    # never taken up. Nothing orders two ledgers, so nothing says which of two
    # such entries came first: each is a failure where it stands, whatever
    # order the ledgers were supplied in.
    def fail_at(place: tuple[str, int], message: str) -> None:
        by_id[place[0]].result["failures"].append(_finding(place[0], "handoff", message, place[1]))

    def elsewhere(places: list[tuple[str, int]] | None, here: str) -> list[str]:
        return sorted({ledger for ledger, _ in places or [] if ledger != here})

    for handoff_hash, places in taken_up.items():
        for place in places:
            also = elsewhere(places, place[0])
            if also:
                fail_at(
                    place, f"accepts a handoff that is also accepted in ledger {', '.join(also)}"
                )
            refused = elsewhere(declined.get(handoff_hash), place[0])
            if refused:
                fail_at(place, f"accepts a handoff that is declined in ledger {', '.join(refused)}")
    for handoff_hash, places in declined.items():
        for place in places:
            taken = elsewhere(taken_up.get(handoff_hash), place[0])
            if taken:
                fail_at(place, f"declines a handoff that is accepted in ledger {', '.join(taken)}")

    # ── derived state and the verdict ─────────────────────────────────────────
    for handoff in result["handoffs"]:
        answer_status = returned.get(handoff["hash"])
        if handoff["hash"] in closed:
            handoff["state"] = "closed"
        elif answer_status == "declined":
            handoff["state"] = "declined"
        elif answer_status is not None:
            handoff["state"] = "returned"
        elif handoff["hash"] in accepted:
            handoff["state"] = "accepted"

    seen: dict[tuple[str, str], dict[str, Any]] = {}
    for run in passes:
        for checked in run.ordered:
            if checked is None:
                continue
            actor = checked[0]["entry"]["actor"]
            seen.setdefault(
                (actor["kid"], actor["id"]),
                {
                    "id": actor["id"],
                    "type": actor["type"],
                    "kid": actor["kid"],
                    "trusted": actor["kid"] in index,
                },
            )
        _settle(run.result)
        result["failures"].extend(run.result["failures"])
        result["unchecked"].extend(run.result["unchecked"])
    result["signers"] = list(seen.values())
    result["notSupplied"] = sorted(not_supplied)
    # §11 — a cited ledger that was not supplied is a check that was not run,
    # even when every entry cited from it travelled as a copy that verifies.
    for ledger in result["notSupplied"]:
        result["unchecked"].append(
            _finding(
                ledger,
                "cited-entry",
                f"ledger {ledger} is cited and was not supplied: its chain, and whether it still holds the entries cited from it, were not checked",
            )
        )
    result["result"] = _verdict(result["failures"], result["unchecked"])
    return result


__all__ = ["verify_ledger", "verify_workstream"]
