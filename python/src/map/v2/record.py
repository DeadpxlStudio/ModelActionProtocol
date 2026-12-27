"""MAP v0.2 — records (spec/SPEC-v0.2-draft.md §3–§6).

A record is an entry, its hash, its signature and, optionally, the content
the entry commits to. The whole entry is hashed and signed: there is no list
of hashed fields to get wrong.

Records are plain JSON values here (``dict``, ``list``, ``str``, ``int``,
``bool``, ``None``), exactly as ``json.loads`` returns them. A verifier reads
what someone else wrote, and a model that filled in defaults or dropped
unknown members would hide the very things it is there to find.
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Callable
from typing import Any

from ..core.canonical import canonical_str

MAP_V2_VERSION = "0.2.0"
GENESIS_HASH = "0" * 64

KINDS = ("ACTION", "HANDOFF", "ACCEPT", "RETURN", "APPROVAL", "REVIEW", "ROLLBACK", "HEAD")

# ─── digests ────────────────────────────────────────────────────────────────

# §5 — the deepest a value may nest: an entry, or a value an entry commits to.
MAX_DEPTH = 64

_MAX_SAFE_INTEGER = 2**53 - 1


class _NoCanonicalFormError(Exception):
    """Carries the reason a value has no canonical form."""


def _as_read(value: Any, depth: int = 0) -> Any:
    """The value as §5 reads it, or ``_NoCanonicalFormError``.

    Numbers are IEEE 754 doubles. Python keeps an integer of any size, so an
    integer no double can hold exactly is read as the nearest double, which
    is what a parser with only doubles (ECMAScript's) makes of the same
    digits. Two verifiers then compute the same digest from the same file.
    """
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
            raise _NoCanonicalFormError("holds a string that is not well-formed Unicode")
        return value
    if isinstance(value, int):
        if -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
            return value
        try:
            return float(value)
        except OverflowError:
            raise _NoCanonicalFormError("holds a number that is not finite") from None
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise _NoCanonicalFormError("holds a number that is not finite")
        return value
    if isinstance(value, (list, dict)):
        if depth >= MAX_DEPTH:
            raise _NoCanonicalFormError(f"nests deeper than {MAX_DEPTH} levels")
        if isinstance(value, list):
            return [_as_read(item, depth + 1) for item in value]
        read: dict[str, Any] = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise _NoCanonicalFormError("holds a value that is not JSON")
            if any(0xD800 <= ord(char) <= 0xDFFF for char in key):
                raise _NoCanonicalFormError("holds a member name that is not well-formed Unicode")
            read[key] = _as_read(item, depth + 1)
        return read
    raise _NoCanonicalFormError("holds a value that is not JSON")


def uncanonical(value: Any) -> str | None:
    """§5 — why a JSON value has no canonical form, or ``None`` when it has one.

    RFC 8785 §3.1 takes I-JSON only: every number a finite double, every
    string expressible as Unicode. MAP adds a limit on nesting, so that no
    value a verifier is handed can exhaust it. A verifier asks this before it
    hashes anything it did not write.
    """
    try:
        _as_read(value)
    except _NoCanonicalFormError as error:
        return str(error)
    return None


def canonical(value: Any) -> str:
    """RFC 8785 canonical JSON of a value.

    Raises ``ValueError`` for a value that has no canonical form (§5), so
    that nobody signs one by accident.
    """
    try:
        read = _as_read(value)
    except _NoCanonicalFormError as error:
        raise ValueError(f"MAP: the value {error} and has no digest") from None
    return canonical_str(read)


def digest(value: Any) -> str:
    """§5 — SHA-256 of the canonical JSON of a value, as lowercase hex."""
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


# ─── the shape of an entry (§3, §4) ─────────────────────────────────────────
#
# A small schema language: each checker takes a value and the path to it, and
# appends what is wrong. Objects are strict: a member the specification does
# not name is a problem, because an entry is signed whole and an unknown
# member is a signed statement nobody can read.

Problems = list[str]
Checker = Callable[[Any, tuple[Any, ...], Problems], None]

_DIGEST = re.compile(r"[0-9a-f]{64}")
_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")


def _at(path: tuple[Any, ...], message: str) -> str:
    return f"{'.'.join(str(part) for part in path) if path else 'entry'}: {message}"


def _digest(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    if not (isinstance(value, str) and _DIGEST.fullmatch(value)):
        out.append(_at(path, "expected 64 lowercase hex characters"))


def _timestamp(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    if not (isinstance(value, str) and _TIMESTAMP.fullmatch(value)):
        out.append(_at(path, "expected YYYY-MM-DDTHH:MM:SS.sssZ"))


def _string(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    if not isinstance(value, str):
        out.append(_at(path, "expected a string"))


def _name(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    if not (isinstance(value, str) and len(value) >= 1):
        out.append(_at(path, "expected a string that is not empty"))


def _ledger_id(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    # §3.2 — 1 to 128 code points, so that every implementation counts alike.
    if not (isinstance(value, str) and 1 <= len(value) <= 128):
        out.append(_at(path, "expected a string of 1 to 128 characters"))


def _index(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    # A JSON number that is a whole number: 3 and 3.0 are the same number.
    whole = (isinstance(value, int) and not isinstance(value, bool)) or (
        isinstance(value, float) and value.is_integer()
    )
    if not (whole and 0 <= value <= _MAX_SAFE_INTEGER):
        out.append(_at(path, "expected a whole number that is not negative"))


def _anything(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    return None


def _one_of(*allowed: str) -> Checker:
    def check(value: Any, path: tuple[Any, ...], out: Problems) -> None:
        if not (isinstance(value, str) and value in allowed):
            out.append(_at(path, f"expected one of {', '.join(allowed)}"))

    return check


def _exactly(wanted: Any) -> Checker:
    def check(value: Any, path: tuple[Any, ...], out: Problems) -> None:
        if type(value) is not type(wanted) or value != wanted:
            out.append(_at(path, f"expected {wanted!r}"))

    return check


def _list_of(item: Checker, *, at_least: int = 0) -> Checker:
    def check(value: Any, path: tuple[Any, ...], out: Problems) -> None:
        if not isinstance(value, list):
            out.append(_at(path, "expected a list"))
            return
        if len(value) < at_least:
            out.append(_at(path, f"expected at least {at_least} element(s)"))
        for i, element in enumerate(value):
            item(element, (*path, i), out)

    return check


def _object(required: dict[str, Checker], optional: dict[str, Checker] | None = None) -> Checker:
    optional = optional or {}

    def check(value: Any, path: tuple[Any, ...], out: Problems) -> None:
        if not isinstance(value, dict):
            out.append(_at(path, "expected an object"))
            return
        for key, checker in required.items():
            if key not in value:
                out.append(_at((*path, key), "is missing"))
            else:
                checker(value[key], (*path, key), out)
        for key, checker in optional.items():
            if key in value:
                checker(value[key], (*path, key), out)
        unknown = [key for key in value if key not in required and key not in optional]
        if unknown:
            out.append(_at(path, f"unrecognized member(s): {', '.join(map(repr, unknown))}"))

    return check


def _map_of(key_ok: Callable[[str], bool], item: Checker) -> Checker:
    def check(value: Any, path: tuple[Any, ...], out: Problems) -> None:
        if not isinstance(value, dict):
            out.append(_at(path, "expected an object"))
            return
        for key, element in value.items():
            if not key_ok(key):
                out.append(_at((*path, key), "is not a valid key here"))
            item(element, (*path, key), out)

    return check


_ACTOR = _object(
    {"id": _name, "type": _one_of("agent", "human", "service"), "kid": _name},
    {"onBehalfOf": _name},
)
_INTENT = _object(
    {},
    {"goal": _string, "taskRef": _digest, "grantRef": _digest, "inputDigests": _list_of(_digest)},
)
_REF = _object({"ledger": _ledger_id, "entryHash": _digest}, {"head": _digest})

_BODIES: dict[str, Checker] = {
    "ACTION": _object(
        {
            "tool": _name,
            "input": _digest,
            "outcome": _one_of("executed", "failed", "held"),
            "stateBefore": _digest,
            "stateAfter": _digest,
        },
        {
            "output": _digest,
            "reversal": _object(
                {"strategy": _one_of("COMPENSATE", "RESTORE", "ESCALATE")}, {"captured": _digest}
            ),
            "critic": _object(
                {"verdict": _one_of("PASS", "CORRECTED", "FLAGGED"), "reason": _string},
                {"model": _string, "correction": _object({"tool": _name, "input": _digest})},
            ),
            "corrects": _digest,
        },
    ),
    "HANDOFF": _object(
        {"to": _object({"id": _name}, {"kid": _name}), "task": _digest, "scope": _list_of(_name)},
        {"approval": _list_of(_name), "expires": _timestamp},
    ),
    "ACCEPT": _object({"accepts": _digest, "as": _one_of("task", "result")}),
    "RETURN": _object(
        {"handoff": _digest, "status": _one_of("completed", "failed", "declined")},
        {"result": _digest},
    ),
    "APPROVAL": _object(
        {"subject": _digest, "decision": _one_of("approved", "rejected")}, {"note": _string}
    ),
    "REVIEW": _object(
        {
            "from": _index,
            "to": _index,
            "toHash": _digest,
            "verdict": _one_of("accepted", "disputed"),
        },
        {"note": _string},
    ),
    "ROLLBACK": _object(
        {
            "target": _digest,
            "reversed": _list_of(
                _object(
                    {"entry": _digest, "strategy": _one_of("RESTORE", "COMPENSATE")},
                    {"result": _digest},
                )
            ),
            "stateAfter": _digest,
        },
        {"failed": _object({"entry": _digest, "reason": _string})},
    ),
    "HEAD": _object({}, {"final": _exactly(True)}),
}


def _entry_schema(entry: Any) -> Problems:
    out: Problems = []
    if not isinstance(entry, dict):
        return [_at((), "expected an object")]
    kind = entry.get("kind")
    if not (isinstance(kind, str) and kind in _BODIES):
        return [_at(("kind",), f"expected one of {', '.join(KINDS)}")]
    _object(
        {
            "v": _exactly("0.2"),
            "ledger": _ledger_id,
            "sequence": _index,
            "parentHash": _digest,
            "timestamp": _timestamp,
            "kind": _anything,
            "actor": _ACTOR,
            "lineage": _list_of(_name, at_least=1),
            "body": _BODIES[kind],
        },
        {
            "intent": _INTENT,
            "refs": _list_of(_REF),
            "ext": _map_of(lambda key: True, _anything),
        },
    )(entry, (), out)
    return out


def shape_problems(entry: Any) -> Problems:
    """Check an entry against §3 and §4. An empty list means it is well formed."""
    # First, and before anything walks the value: an entry that cannot be
    # canonicalized cannot be hashed, so it has no place in a chain (§5).
    reason = uncanonical(entry)
    if reason is not None:
        return [f"entry: {reason}"]

    problems = _entry_schema(entry)
    if problems:
        return problems

    kind, body, actor = entry["kind"], entry["body"], entry["actor"]
    intent = entry.get("intent") or {}
    if entry["lineage"][-1] != actor["id"]:
        problems.append("lineage: the last element is not actor.id")

    if kind == "ACTION":
        if body["outcome"] == "held":
            if "output" in body:
                problems.append("body.output: a held action has no output")
            if body["stateAfter"] != body["stateBefore"]:
                problems.append("body.stateAfter: a held action leaves the state as it was")
    elif kind == "HANDOFF":
        scope = body["scope"]
        if len(set(scope)) != len(scope):
            problems.append("body.scope: duplicates")
        approval = body.get("approval", [])
        if len(set(approval)) != len(approval):
            problems.append("body.approval: duplicates")
        if any(tool not in scope for tool in approval):
            problems.append("body.approval: holds a name that is not in body.scope")
    elif kind == "ACCEPT":
        if body["as"] == "task" and intent.get("taskRef") != body["accepts"]:
            problems.append("intent.taskRef: accepting a task, it must equal body.accepts")
    elif kind == "RETURN":
        if intent.get("taskRef") != body["handoff"]:
            problems.append("intent.taskRef: it must equal body.handoff")
    elif kind in ("APPROVAL", "REVIEW"):
        if actor["type"] != "human":
            what = "an approval" if kind == "APPROVAL" else "a review"
            problems.append(f"actor.type: {what} is signed by a human")
        if kind == "REVIEW" and body["to"] < body["from"]:
            problems.append("body.to: earlier than body.from")
    return problems


# A carried copy is a record without its content (§3.7).
def _copy(value: Any, path: tuple[Any, ...], out: Problems) -> None:
    if not isinstance(value, dict):
        out.append(_at(path, "expected an object"))
        return
    _object({"entry": _anything, "hash": _digest, "sig": _string})(value, path, out)
    if "entry" in value:
        out.extend(_at((*path, "entry"), problem) for problem in _entry_schema(value["entry"]))


_CONTENT = _object(
    {},
    {
        "values": _map_of(lambda key: bool(_DIGEST.fullmatch(key)), _anything),
        "cited": _list_of(_copy),
    },
)


# A key set is the verifier's own trust decision, but it can arrive from
# outside (a file, or the keys an export embeds), so it is read as strictly
# as a ledger is. Rows and keys may carry members MAP does not use.
def key_set_problems(keys: Any) -> Problems:
    """Check a key set (§7). An empty list means it is well formed."""
    out: Problems = []
    if not isinstance(keys, dict):
        return ["it: expected an object"]
    rows = keys.get("keys")
    if not isinstance(rows, list):
        return ["keys: expected a list"]
    for i, row in enumerate(rows):
        path: tuple[Any, ...] = ("keys", i)
        if not isinstance(row, dict):
            out.append(_at(path, "expected an object"))
            continue
        _name(row.get("kid"), (*path, "kid"), out)
        actor = row.get("actor")
        if not isinstance(actor, dict):
            out.append(_at((*path, "actor"), "expected an object"))
        else:
            _name(actor.get("id"), (*path, "actor", "id"), out)
            _one_of("agent", "human", "service")(actor.get("type"), (*path, "actor", "type"), out)
        jwk = row.get("jwk")
        if not isinstance(jwk, dict):
            out.append(_at((*path, "jwk"), "expected an object"))
        else:
            _exactly("OKP")(jwk.get("kty"), (*path, "jwk", "kty"), out)
            _exactly("Ed25519")(jwk.get("crv"), (*path, "jwk", "crv"), out)
            _string(jwk.get("x"), (*path, "jwk", "x"), out)
    return out


def record_problems(record: Any) -> Problems:
    """Check a record's own members (§3.1). The entry is checked by ``shape_problems``."""
    out: Problems = []
    _object({"entry": _anything, "hash": _digest, "sig": _string}, {"content": _CONTENT})(
        record, (), out
    )
    return out


__all__ = [
    "GENESIS_HASH",
    "KINDS",
    "MAP_V2_VERSION",
    "MAX_DEPTH",
    "canonical",
    "digest",
    "key_set_problems",
    "record_problems",
    "shape_problems",
    "uncanonical",
]
