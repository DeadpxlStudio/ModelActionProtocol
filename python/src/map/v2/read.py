"""MAP v0.2 — reading a file (spec/SPEC-v0.2-draft.md §12.1).

A signature covers the canonical form of an entry, not the bytes of the file
the entry travels in. Two verifiers can only agree about a file if they first
read the same value out of it, and JSON readers differ at the edges: bytes
that are not UTF-8, text nested very deep, ``NaN``. §12.1 says what a reader
does with each. This is that reader, and every MAP tool reads a ledger and a
key set through it.

``json.loads`` on its own is not it. It takes ``NaN`` and ``Infinity``, which
are not JSON. It refuses an integer of more than 4,300 digits on Python 3.11
and later and keeps one on earlier versions. And how deep it reads depends on
the interpreter: Python 3.9 gives up at a thousand levels, Python 3.14 reads a
hundred thousand.
"""

from __future__ import annotations

import json
import re
from typing import Any

# §12.1 — the deepest arrays and objects may nest in a file a reader accepts.
MAX_TEXT_DEPTH = 128

# A whole string, or one bracket. In text that is JSON, every bracket this
# finds is outside a string.
_STRING_OR_BRACKET = re.compile(r'"(?:[^"\\]|\\.)*"|[\[\]{}]', re.DOTALL)


def _nesting(text: str) -> int:
    """How deep arrays and objects nest in JSON text.

    Exact for text that is JSON; text that is not is refused by the parser
    whatever this returns.
    """
    depth = deepest = 0
    for token in _STRING_OR_BRACKET.finditer(text):
        first = token.group()[0]
        if first in "[{":
            depth += 1
            if depth > deepest:
                deepest = depth
        elif first in "]}":
            depth -= 1
    return deepest


def _not_json(name: str) -> Any:
    raise ValueError(f"MAP: {name} is not JSON")


def _integer(digits: str) -> int | float:
    # More than 309 digits is more than any double holds, which is how §5
    # reads numbers: it is infinite, whatever the interpreter's own limit on
    # the length of an integer.
    return float(digits) if len(digits) > 330 else int(digits)


def read_json(source: str | bytes | bytearray) -> Any:
    """Read a ledger export or a key set, from the bytes of a file or from text.

    Raises ``ValueError`` for a file that is not readable, as §12.1 says every
    reader does: bytes that are not UTF-8, a byte order mark, text that is not
    JSON (RFC 8259), or text nested deeper than ``MAX_TEXT_DEPTH``.

    What it returns can still hold values with no canonical form (a number
    too large for a double, half of a surrogate pair). Those are for the
    verifier to report, record by record (§5).
    """
    if isinstance(source, (bytes, bytearray)):
        try:
            text = bytes(source).decode("utf-8")
        except UnicodeDecodeError:
            raise ValueError("MAP: the file is not UTF-8") from None
    else:
        text = source
    if text.startswith("\ufeff"):
        raise ValueError("MAP: the file starts with a byte order mark")
    if _nesting(text) > MAX_TEXT_DEPTH:
        raise ValueError(f"MAP: the file nests deeper than {MAX_TEXT_DEPTH} levels")
    # Of two members with one name, json keeps the last, as §12.1 asks.
    return json.loads(text, parse_constant=_not_json, parse_int=_integer)


__all__ = ["MAX_TEXT_DEPTH", "read_json"]
