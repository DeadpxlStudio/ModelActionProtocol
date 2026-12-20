"""Python half of the cross-language differential test for the v0.2 draft.

Run the whole test from the repository root::

    npm run build && npm run test:differential-v2

``scripts/differential-v2.mjs`` writes the cases, runs the TypeScript verifier
on them and compares the two sets of answers; that file explains what the
cases are aimed at. This half reads the cases and prints what the Python
verifier says about each: one line of JSON per case.

On its own::

    python python/scripts/differential_v2.py <cases.jsonl>

A case is ``{"ledgers": [<text of a file>, …], "keys": <key set>}``. The
answer is the result of ``verify_workstream``, or ``{"unreadable": true}``
when a file is not readable (spec §12.1), or ``{"threw": "key set"}`` when the
key set is refused. Anything else the verifier raises is reported as
``{"threw": <what>}``, and the test fails on it: a verifier never raises on a
ledger, whatever the ledger holds.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from map.v2 import read_json, verify_workstream


def answer(case: dict[str, Any]) -> dict[str, Any]:
    try:
        ledgers = [read_json(text) for text in case["ledgers"]]
    except ValueError:
        return {"unreadable": True}
    try:
        return verify_workstream(ledgers, case["keys"])
    except ValueError as error:
        if "key set" in str(error):
            return {"threw": "key set"}
        return {"threw": f"{type(error).__name__}: {error}"}
    except Exception as error:  # noqa: BLE001 - whatever it is, it is the finding
        return {"threw": f"{type(error).__name__}: {error}"}


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    with Path(sys.argv[1]).open(encoding="utf-8") as cases:
        for line in cases:
            if line.strip():
                # The cases file is written by the other half and is plain JSON.
                print(json.dumps(answer(json.loads(line)), ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
