"""Seed one bug at a time into the Python v0.2 verifier, and see whether the
cross-language differential test notices.

The differential (``scripts/differential-v2.mjs``) holds the TypeScript and
Python verifiers to the same findings on random and damaged workstreams. A
check of it is a bug it cannot see. Each mutant below changes one rule of the
Python verifier; the differential should then fail. A mutant it passes is a
rule no case reaches, or one whose breach the two verifiers report the same
way anyway.

Run it from the repository root, with an interpreter that has the ``v2``
extra, after ``npm run build``::

    python python/scripts/mutate_v2.py [--cases 2000] [--seed 11] [--jobs 4] [--only REGEX]

The default, 2,000 cases, is the size CI runs; at that size each kind of
damage is the focus of seven or eight cases. Every mutant gets its own
temporary copy of ``python/src``, so mutants run side by side (``--jobs``) and
the working tree is never written. A mutant whose source text no longer
matches is reported as not applied: update its text when the verifier
changes. About 20 minutes for all of them with four jobs. Exit status 1 when
a mutant not listed in EQUIVALENT is missed, or a mutant no longer applies.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

V = "map/v2/verify.py"
R = "map/v2/record.py"
G = "map/v2/sign.py"
D = "map/v2/read.py"

MUTANTS = [
 # ── §8, one ledger ──
 ("ledger id not checked", V, 'if entry["ledger"] != ledger_id:', 'if False:'),
 ("sequence not checked", V, 'if entry["sequence"] != i:', 'if False:'),
 ("chain not checked", V, 'elif entry["parentHash"] != previous_hash:', 'elif False:'),
 ("chain after a malformed record: checked against nothing instead of skipped", V, 'if previous_hash is None:\n            run.skip(', 'if False:\n            run.skip('),
 ("hash not checked", V, 'if record["hash"] != digest(entry):', 'if False:'),
 ("a failed signature not reported", V, 'if status == "failed":\n            run.fail("signature", str(message), i)', 'if False:\n            run.fail("signature", str(message), i)'),
 ("an unchecked signature not reported", V, 'if status == "unchecked":\n            run.skip("signature", str(message), i)', 'if False:\n            run.skip("signature", str(message), i)'),
 ("key bound to another actor accepted", V, 'if row["actor"]["id"] != actor["id"] or row["actor"]["type"] != actor["type"]:', 'if False:'),
 ("key bound to another type accepted", V, 'if row["actor"]["id"] != actor["id"] or row["actor"]["type"] != actor["type"]:', 'if row["actor"]["id"] != actor["id"]:'),
 ("carried value: digest not checked", V, 'if uncanonical(value) is not None or digest(value) != key:', 'if uncanonical(value) is not None:'),
 ("carried copy: hash not checked", V, 'if shape_problems(copy["entry"]) or copy["hash"] != digest(copy["entry"]):', 'if shape_problems(copy["entry"]):'),
 ("carried copy: failed signature accepted", V, 'if copy_status == "failed":', 'if False:'),
 ("carried copy: unchecked signature not reported", V, 'if copy_status == "unchecked":', 'if False:'),
 ("time: equal timestamps refused", V, 'entry["timestamp"] < previous_time', 'entry["timestamp"] <= previous_time'),
 ("time not checked", V, 'if previous_time is not None and entry["timestamp"] < previous_time:', 'if False:'),
 ("citations: a local citation may point anywhere", V, '            if local:\n                run.fail("citations", f"{field} does not name an earlier entry of this ledger", i)', '            if False:\n                run.fail("citations", f"{field} does not name an earlier entry of this ledger", i)'),
 ("citations: a remote citation needs no refs row", V, 'row["entryHash"] == cited_hash and row["ledger"] != ledger_id for row in rows', 'True for row in rows'),
 ("citations: a refs row naming this ledger counts", V, 'row["entryHash"] == cited_hash and row["ledger"] != ledger_id for row in rows', 'row["entryHash"] == cited_hash for row in rows'),
 ("closure not checked", V, 'if closed_at is not None:\n            run.fail("closure"', 'if False:\n            run.fail("closure"'),
 ("closed reported for a ledger that goes on after its closing HEAD", V, 'closed_at is not None and closed_at == len(records) - 1', 'closed_at is not None'),
 ("a second closing HEAD moves the close", V, 'entry["body"].get("final") is True and closed_at is None:', 'entry["body"].get("final") is True:'),
 ("grantRef may name any kind", V, 'if grant is not None and grant["kind"] != "APPROVAL":', 'if False:'),
 ("corrects may name any kind", V, 'if corrected is not None and corrected["kind"] != "ACTION":', 'if False:'),
 ("an approval's subject need not be held", V, 'subject["kind"] == "ACTION" and subject["body"]["outcome"] == "held"', 'subject["kind"] == "ACTION"'),
 ("a review may cover itself", V, '        if to >= i:\n            run.fail("citations", f"reviews through', '        if to > i:\n            run.fail("citations", f"reviews through'),
 ("a review's toHash not checked", V, 'elif last is None or last[0]["hash"] != body["toHash"]:', 'elif False:'),
 ("a rollback may reverse any kind", V, 'if reversed_entry is not None and reversed_entry["kind"] != "ACTION":', 'if False:'),
 ("two different rows for one kid accepted", V, 'raise ValueError(f"MAP: the key set has two different rows for kid {row[\'kid\']}")', 'pass'),
 ("envelope: protocol not checked", V, 'if envelope.get("protocol") != "map":', 'if False:'),
 ("envelope: version not checked", V, 'if not (isinstance(version, str) and version.startswith("0.2.")):', 'if False:'),
 ("envelope: any 0.x version", V, 'version.startswith("0.2.")', 'version.startswith("0.")'),
 ("envelope: a missing ledger id not reported", V, 'if not (isinstance(named, str) and len(named) > 0):\n        run.fail("envelope", "the export names no ledger")', 'if False:\n        run.fail("envelope", "the export names no ledger")'),
 ("two ledgers with one id accepted", V, 'run.fail("ledger", "two ledgers with this id were supplied")', 'pass'),
 # ── §9, a workstream ──
 ("lineage under no task not checked", V, 'if entry["lineage"] != [actor["id"]]:', 'if False:'),
 ("taskRef may name any kind", V, 'elif named["kind"] != "HANDOFF":', 'elif named["kind"] not in ("HANDOFF", "ACTION", "ACCEPT", "RETURN", "APPROVAL", "REVIEW", "ROLLBACK", "HEAD") :'),
 ("a handoff's kid not checked", V, 'if to["id"] != actor["id"] or ("kid" in to and to["kid"] != actor["kid"]):', 'if to["id"] != actor["id"]:'),
 ("a handoff's recipient not checked", V, 'if to["id"] != actor["id"] or ("kid" in to and to["kid"] != actor["kid"]):', 'if False:'),
 ("lineage under a task not checked", V, 'if entry["lineage"] != [*task["lineage"], actor["id"]]:', 'if False:'),
 ("expiry: the instant of expiry is too late", V, 'kind != "RETURN" and entry["timestamp"] > expires', 'kind != "RETURN" and entry["timestamp"] >= expires'),
 ("expiry: a return is also too late", V, 'kind != "RETURN" and entry["timestamp"] > expires', 'entry["timestamp"] > expires'),
 ("expiry not checked", V, 'if expires is not None and kind != "RETURN" and entry["timestamp"] > expires:', 'if False:'),
 ("a second accept in one ledger accepted", V, '                        if task_ref in accepted_here:\n                            fail("handoff", "accepts a handoff it has already accepted", i)\n                        elif', '                        if False:\n                            fail("handoff", "accepts a handoff it has already accepted", i)\n                        elif'),
 ("an accept after a return accepted", V, 'elif task_ref in returned_here:\n                            fail("handoff", "accepts a handoff it has already handed back", i)', 'elif False:\n                            fail("handoff", "accepts a handoff it has already handed back", i)'),
 ("a second return accepted", V, '                        if task_ref in returned_here:\n                            fail("handoff", "returns a handoff it has already returned", i)', '                        if False:\n                            fail("handoff", "returns a handoff it has already returned", i)'),
 ("a decline after an accept accepted", V, 'elif body["status"] == "declined" and task_ref in accepted_here:', 'elif False:'),
 ("a return with no accept accepted", V, 'elif body["status"] != "declined" and task_ref not in accepted_here:', 'elif False:'),
 ("work before accepting accepted", V, '                        if task_ref not in accepted_here:\n                            fail("handoff", "works under a handoff it has not accepted", i)', '                        if False:\n                            fail("handoff", "works under a handoff it has not accepted", i)'),
 ("work after returning accepted", V, 'elif task_ref in returned_here:\n                            fail("handoff", "works under a handoff it has already returned", i)', 'elif False:\n                            fail("handoff", "works under a handoff it has already returned", i)'),
 ("a tool outside the scope accepted", V, 'if kind == "ACTION" and body["tool"] not in scope:', 'if False:'),
 ("a widened scope accepted", V, '                        if widened:', '                        if False:'),
 ("a dropped approval accepted", V, '                        if dropped:', '                        if False:'),
 ("a longer expiry accepted", V, '"expires" not in body or body["expires"] > expires', 'False'),
 ("no expiry passed on accepted", V, '"expires" not in body or body["expires"] > expires', '"expires" in body and body["expires"] > expires'),
 ("a root with a task counted as a root", V, '                if task_ref is None:\n                    result["roots"].append(', '                if True:\n                    result["roots"].append('),
 ("accepting anything as a result", V, 'if answer is not None and answer["kind"] != "RETURN":', 'if answer is not None and answer["kind"] not in ("RETURN", "HANDOFF"):'),
 ("a result for someone else's handoff accepted", V, '                        or handoff["actor"]["id"] != actor["id"]\n', '\n'),
 ("a result signed by someone else accepted", V, 'if handoff["body"]["to"]["id"] != answer["actor"]["id"]:', 'if False:'),
 ("delivery under another task accepted", V, 'if (handoff.get("intent") or {}).get("taskRef") != task_ref or handoff[', 'if False and handoff['),
 ("a handoff never closes", V, 'closed.add(answer["body"]["handoff"])', 'pass'),
 ("witness rows not checked", V, '                if row["ledger"] != ledger_id:\n                    locate(row, checked, "refs")', '                if False:\n                    locate(row, checked, "refs")'),
 ("a review signed by an unknown key counts", V, 'if kind == "REVIEW" and signature == "verified":', 'if kind == "REVIEW":'),
 ("a review covers one record fewer", V, 'covered[to + 1] -= 1', 'covered[to] -= 1'),
 ("a review of a rewritten range counts", V, 'if last is not None and last[0]["hash"] == body["toHash"]:', 'if last is not None:'),
 ("ESCALATE needs no approval", V, '(body.get("reversal") or {}).get("strategy") == "ESCALATE" or (', 'False or ('),
 ("the task's approval list is ignored", V, 'task is not None and body["tool"] in task["body"].get("approval", [])', 'False'),
 ("an approval written after the action counts", V, '                        or grant[1] >= i\n', '\n'),
 ("a rejection counts as approval", V, 'if approval["body"]["decision"] != "approved":', 'if False:'),
 ("an approval for another actor's action counts", V, '                            or subject["actor"]["id"] != actor["id"]\n', '\n'),
 ("an approval for another tool counts", V, '                            or subject["body"]["tool"] != body["tool"]\n', '\n'),
 ("an approval for another input counts", V, '                            or subject["body"]["input"] != body["input"]\n', '\n'),
 ("an approval under another task counts", V, '                            or (subject.get("intent") or {}).get("taskRef") != task_ref\n', '\n'),
 ("an approval can be used twice", V, 'elif grant[0]["hash"] in spent_approvals:', 'elif False:'),
 ("an approval by an unknown key is not flagged", V, 'elif grant[2] == "unchecked":', 'elif False:'),
 ("unavailable tasks not reported", V, 'for task_ref, count in unavailable_tasks.items():', 'for task_ref, count in []:'),
 ("unreviewed: held actions listed", V, 'if entry["kind"] != "ACTION" or entry["body"]["outcome"] == "held":\n                continue', 'if entry["kind"] != "ACTION":\n                continue'),
 ("unreviewed: nothing listed", V, '            if reviews == 0:', '            if False:'),
 ("untasked: nothing listed", V, 'if "taskRef" not in (entry.get("intent") or {}):', 'if False:'),
 ("accepted in two ledgers: not reported", V, '            if also:', '            if False:'),
 ("accepted here, declined there: the accept not reported", V, '            if refused:', '            if False:'),
 ("accepted here, declined there: the decline not reported", V, '            if taken:', '            if False:'),
 ("a declined handoff shown as returned", V, 'elif answer_status == "declined":\n            handoff["state"] = "declined"', 'elif answer_status == "declined":\n            handoff["state"] = "returned"'),
 ("an accepted handoff shown as offered", V, 'elif handoff["hash"] in accepted:\n            handoff["state"] = "accepted"', 'elif False:\n            handoff["state"] = "accepted"'),
 ("every signer shown as trusted", V, '"trusted": actor["kid"] in index,', '"trusted": True,'),
 ("ledgers not supplied are not listed", V, 'not_supplied.add(row["ledger"])', 'pass'),
 ("a copy from another ledger stands for a ledger not supplied", V, 'elif copy[0]["entry"]["ledger"] != row["ledger"]:', 'elif False:'),
 ("a missing record: a copy signed by the citing actor counts", V, '                and copy[0]["entry"]["actor"]["id"] != citing[0]["entry"]["actor"]["id"]\n', '\n'),
 ("a missing record: a copy from another ledger counts", V, '                and copy[0]["entry"]["ledger"] == row["ledger"]\n', '\n'),
 ("a missing record with a copy by an unknown key: failed, not unchecked", V, 'if copy is not None and signed_by_another and copy[1] == "unchecked":', 'if False:'),
 ("a head before the cited entry accepted", V, 'elif there is not None and head[1] < there[1]:', 'elif False:'),
 ("a head the ledger does not hold accepted", V, '                    if head is None:\n                        missing(', '                    if False:\n                        missing('),
 ("a later record with the same hash replaces the first", V, 'run.by_hash.setdefault(record["hash"], checked)', 'run.by_hash[record["hash"]] = checked'),
 # ── shape ──
 ("a whole number must be an int", R, ' or (\n        isinstance(value, float) and value.is_integer()\n    )', ''),
 ("ledger id of 129", R, '1 <= len(value) <= 128', '1 <= len(value) <= 129'),
 ("lineage need not end in the actor", R, 'if entry["lineage"][-1] != actor["id"]:', 'if False:'),
 ("a held action may have an output", R, '            if "output" in body:', '            if False:'),
 ("a held action may change the state", R, 'if body["stateAfter"] != body["stateBefore"]:', 'if False:'),
 ("scope may repeat a name", R, 'if len(set(scope)) != len(scope):', 'if False:'),
 ("approval may repeat a name", R, 'if len(set(approval)) != len(approval):', 'if False:'),
 ("approval may name a tool outside scope", R, 'if any(tool not in scope for tool in approval):', 'if False:'),
 ("accepting a task needs no taskRef", R, 'if body["as"] == "task" and intent.get("taskRef") != body["accepts"]:', 'if False:'),
 ("a return needs no taskRef", R, 'if intent.get("taskRef") != body["handoff"]:', 'if False:'),
 ("an agent may approve", R, '        if actor["type"] != "human":', '        if False:'),
 ("a review may end before it starts", R, 'if kind == "REVIEW" and body["to"] < body["from"]:', 'if False:'),
 ("integers beyond 2^53 are kept exact", R, 'if -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:\n            return value', 'if True:\n            return value'),
 ("nesting limit of 65", R, 'MAX_DEPTH = 64', 'MAX_DEPTH = 65'),
 ("half a surrogate pair in a string accepted", R, '        if any(0xD800 <= ord(char) <= 0xDFFF for char in value):\n            raise _NoCanonicalFormError("holds a string', '        if False:\n            raise _NoCanonicalFormError("holds a string'),
 ("half a surrogate pair in a member name accepted", R, '            if any(0xD800 <= ord(char) <= 0xDFFF for char in key):', '            if False:'),
 ("1 counts as true", R, 'if type(value) is not type(wanted) or value != wanted:', 'if value != wanted:'),
 ("unknown members accepted", R, '        if unknown:', '        if False:'),
 ("any key among carried values", R, '            if not key_ok(key):', '            if False:'),
 ("timestamp without milliseconds accepted", R, r'T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"', r'T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{3})?Z"'),
 ("an empty name accepted", R, 'isinstance(value, str) and len(value) >= 1):\n        out.append(_at(path, "expected a string that is not empty"))', 'isinstance(value, str)):\n        out.append(_at(path, "expected a string that is not empty"))'),
 ("a carried copy's entry not shape-checked with the record", R, '    if "entry" in value:\n        out.extend(', '    if False:\n        out.extend('),
 ("an empty lineage accepted", R, '"lineage": _list_of(_name, at_least=1),', '"lineage": _list_of(_name),'),
 ("uppercase digests accepted", R, '_DIGEST = re.compile(r"[0-9a-f]{64}")', '_DIGEST = re.compile(r"[0-9a-fA-F]{64}")'),
 ("key set: a row with no jwk accepted", R, '        if not isinstance(jwk, dict):\n            out.append(_at((*path, "jwk"), "expected an object"))\n        else:', '        if not isinstance(jwk, dict):\n            pass\n        else:'),
 # ── signatures and keys ──
 ("EdDSA refused", G, 'spelled = header_part in (_spelled_header("Ed25519", kid), _spelled_header("EdDSA", kid))', 'spelled = header_part in (_spelled_header("Ed25519", kid),)'),
 ("any header that parses is accepted", G, '    if not spelled:\n        return False, _header_problem(header_part, kid)', '    if not spelled and _header_problem(header_part, kid) != "header is not the canonical JSON of alg and kid: it holds something else, or is spelled another way":\n        return False, _header_problem(header_part, kid)'),
 ("base64url read leniently", G, '    if base64url(data) != text:\n        raise ValueError("not canonical base64url")', '    if False:\n        raise ValueError("not canonical base64url")'),
 ("a signature of any length", G, '    if len(signature) != 64:\n        return False, "signature is not 64 bytes"', '    if False:\n        return False, "signature is not 64 bytes"'),
 ("a key of small order accepted", G, '    if _is_neutral(point) or not _is_neutral(_multiply(_GROUP_ORDER, point)):', '    if False:'),
 ("only the neutral element refused", G, '    if _is_neutral(point) or not _is_neutral(_multiply(_GROUP_ORDER, point)):', '    if _is_neutral(point):'),
 ("a second spelling of a point accepted", G, '    if y >= _FIELD:\n        return None  # the same point has a smaller spelling', '    y %= _FIELD'),
 ("a key of another curve accepted", G, '        and jwk.get("crv") == "Ed25519"\n', '\n'),
 # ── reading ──
 ("NaN is read", D, 'return json.loads(text, parse_constant=_not_json, parse_int=_integer)', 'return json.loads(text, parse_int=_integer)'),
 ("long integers read by the interpreter's own rule", D, 'return json.loads(text, parse_constant=_not_json, parse_int=_integer)', 'return json.loads(text, parse_constant=_not_json)'),
 ("no limit on nesting", D, '    if _nesting(text) > MAX_TEXT_DEPTH:', '    if False:'),
 ("nesting limit of 127", D, 'MAX_TEXT_DEPTH = 128', 'MAX_TEXT_DEPTH = 127'),
 ("a byte order mark skipped", D, '    if text.startswith("\\ufeff"):\n        raise ValueError("MAP: the file starts with a byte order mark")', '    text = text.removeprefix("\\ufeff")'),
]


# Mutants that cannot change a finding, each for the reason given. They are run
# like the rest, and a run that misses them is not a failure.
EQUIVALENT = {
    "a review may cover itself": (
        "a range that ends at the review fails the next branch instead: its toHash cannot be the hash of the "
        "review itself, so the same check, citations, fails at the same record"
    ),
    "a signature of any length": (
        "cryptography refuses a signature that is not 64 bytes as it refuses a wrong one, so the finding is the same"
    ),
    "a second spelling of a point accepted": (
        "of the 19 spellings with y >= p, with either sign of x, none names a point of the prime-order subgroup, "
        "so the subgroup check refuses every key this would let through"
    ),
    "a key of another curve accepted": "the key set's shape check (record.py) refuses another curve before this line runs",
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--cases", default="2000", help="cases the differential writes for each mutant")
    parser.add_argument("--seed", default="11", help="the differential's seed, the same for every mutant")
    parser.add_argument("--jobs", type=int, default=max(1, (os.cpu_count() or 2) // 2), help="mutants run at once")
    parser.add_argument("--only", default=None, help="run only the mutants whose label matches this regular expression")
    args = parser.parse_args()

    root = pathlib.Path.cwd()
    if not (root / "scripts" / "differential-v2.mjs").exists():
        print("run this from the repository root", file=sys.stderr)
        return 2
    source = root / "python" / "src"
    chosen = [m for m in MUTANTS if args.only is None or re.search(args.only, m[0])]

    def differential(mutant: tuple[str, str, str, str] | None) -> tuple[int | None, str]:
        """Run the differential on a fresh copy of the package, with one mutant
        applied (or none). None for a mutant whose text is not in the source
        exactly once, with the count in place of the output."""
        with tempfile.TemporaryDirectory(prefix="map-mutant-") as scratch:
            copy = pathlib.Path(scratch) / "src"
            shutil.copytree(source, copy, ignore=shutil.ignore_patterns("__pycache__"))
            if mutant is not None:
                _, file, old, new = mutant
                path = copy / file
                text = path.read_text()
                if text.count(old) != 1:
                    return None, str(text.count(old))
                path.write_text(text.replace(old, new))
            env = {
                **os.environ,
                # The differential keeps the cases of a failed run for replay,
                # and a caught mutant is a failed run: they go here, and go with it.
                "TMPDIR": scratch,
                "PYTHON": sys.executable,
                "PYTHONPATH": str(copy),
                "PYTHONDONTWRITEBYTECODE": "1",
                "SEED": args.seed,
                "CASES": args.cases,
            }
            done = subprocess.run(
                ["node", "scripts/differential-v2.mjs"], cwd=root, env=env, capture_output=True, text=True
            )
            return done.returncode, done.stdout + done.stderr

    code, out = differential(None)
    if code != 0:
        print(f"the differential does not pass before any mutation (exit {code}):\n{out[-2000:]}", file=sys.stderr)
        return 2

    outcome: dict[str, int | None] = {}
    start = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        running = {pool.submit(differential, mutant): mutant[0] for mutant in chosen}
        for future in concurrent.futures.as_completed(running):
            label = running[future]
            code, out = future.result()
            outcome[label] = code
            if code is None:
                print(f"not applied ({out} matches) {label}", flush=True)
            else:
                print(("caught " if code else "MISSED ") + label, flush=True)

    caught = [m[0] for m in chosen if outcome[m[0]] not in (None, 0)]
    missed = [m[0] for m in chosen if outcome[m[0]] == 0]
    unapplied = [m[0] for m in chosen if outcome[m[0]] is None]
    broke = [label for label in caught if outcome[label] != 1]
    unexpected = [label for label in missed if label not in EQUIVALENT]
    print(
        f"\n{len(caught)} caught, {len(missed)} missed ({len(missed) - len(unexpected)} of them equivalent), "
        f"{len(unapplied)} not applied, of {len(chosen)}; {args.cases} cases, seed {args.seed}, "
        f"{args.jobs} jobs, {time.time() - start:.0f}s"
    )
    for label in missed:
        print(f"  MISSED: {label}" + (f" (equivalent: {EQUIVALENT[label]})" if label in EQUIVALENT else ""))
    for label in unapplied:
        print("  NOT APPLIED:", label)
    for label in broke:
        print(f"  caught by a run that broke (exit {outcome[label]}), not by a finding:", label)
    return 1 if unexpected or unapplied else 0


if __name__ == "__main__":
    sys.exit(main())
