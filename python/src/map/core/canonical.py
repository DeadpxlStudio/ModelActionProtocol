"""RFC 8785 (JCS) canonicalization, vendored.

Per DESIGN.md §10, MAP Python carries no `jcs` PyPI dependency. This module
implements RFC 8785 directly and is held to it by the shared vectors in
``spec/vectors/v0.1/canonicalization.json``, which the TypeScript reference
implementation (the `canonicalize` npm package on V8) is held to as well.

What it does, by RFC 8785 section:

- §3.2.2.2 strings — only U+0000..U+001F, ``"`` and ``\\`` are escaped;
  everything else is written as it is. A lone surrogate is an error.
- §3.2.2.3 numbers — ECMA-262 ``Number::toString``: plain decimal from 1e-6
  up to (not including) 1e21, exponent form outside that, shortest digits
  that round-trip. NaN and ±Infinity are errors.
- §3.2.3 object keys — sorted by UTF-16 code unit, not by code point.

Python has two number types where JSON has one. A ``float`` is serialized
as the double it is. An ``int`` is serialized as the double an ECMAScript
parser would read from its digits, and is refused when that would drop
digits (RFC 8785 §3.1: number data MUST be expressible as IEEE 754
double-precision values). Carry larger integers as strings.

References:
- RFC 8785 — JSON Canonicalization Scheme.
- ECMA-262 — Number::toString (§7.1.12.1 in the edition RFC 8785 cites).
"""

from __future__ import annotations

import math
import re
from typing import Any

from ..exceptions import ValidationError

# The largest integer below which every integer is a double: 2^53 - 1,
# ECMAScript's Number.MAX_SAFE_INTEGER.
_MAX_SAFE_INTEGER = (1 << 53) - 1

_SHORT_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
}
_NEEDS_ESCAPE = re.compile(r'[\x00-\x1f"\\]')


def _escape(match: re.Match[str]) -> str:
    ch = match.group(0)
    return _SHORT_ESCAPES.get(ch) or f"\\u{ord(ch):04x}"


def _string(value: str) -> str:
    """RFC 8785 §3.2.2.2."""
    return '"' + _NEEDS_ESCAPE.sub(_escape, value) + '"'


def _double(value: float) -> str:
    """ECMA-262 Number::toString for a finite double (RFC 8785 §3.2.2.3).

    ``float.__repr__`` already yields the shortest digits that round-trip,
    which is what ECMAScript requires. Only the layout differs: Python
    switches to exponent form below 1e-4 and from 1e16, pads the exponent
    to two digits, and keeps a trailing ``.0``. This re-lays the same
    digits out the ECMAScript way.
    """
    if value == 0:
        return "0"  # +0 and -0 alike
    if value < 0:
        return "-" + _double(-value)

    mantissa, _, exponent = float.__repr__(value).partition("e")
    whole, _, fraction = mantissa.partition(".")
    digits = whole + fraction
    # value == 0.<digits> × 10^n
    n = len(whole) + (int(exponent) if exponent else 0)
    significant = digits.lstrip("0")
    n -= len(digits) - len(significant)
    digits = significant.rstrip("0")
    k = len(digits)

    if k <= n <= 21:
        return digits + "0" * (n - k)
    if 0 < n <= 21:
        return digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return "0." + "0" * -n + digits
    sign = "-" if n < 1 else "+"
    head = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{head}e{sign}{abs(n - 1)}"


def _float(value: float) -> str:
    if math.isnan(value):
        raise ValidationError("NaN is not permitted in MAP wire format (RFC 8785 §3.2.2.3)")
    if math.isinf(value):
        raise ValidationError("±Infinity is not permitted in MAP wire format (RFC 8785 §3.2.2.3)")
    return _double(value)


def _integer(value: int) -> str:
    if -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
        return int.__repr__(value)
    # Beyond 2^53 - 1 not every integer is a double. An ECMAScript parser
    # reads the digits as the nearest double and writes that double back.
    # Accept the integer only if nothing is lost on the way: it is exactly
    # that double, or it is the digit string ECMAScript writes for it
    # (which is how a ledger written in JavaScript carries such a number).
    try:
        as_double = float(value)
    except OverflowError:
        as_double = math.inf
    if not math.isinf(as_double):
        text = _double(as_double)
        if as_double == value or text == int.__repr__(value):
            return text
    raise ValidationError(
        f"integer {value} is outside the JS safe range [-(2^53-1), 2^53-1] and is not "
        "expressible as an IEEE 754 double; MAP wire format requires JS-representable "
        "numbers (RFC 8785 §3.1). Carry it as a string"
    )


def _key(key: Any) -> str:
    """Object keys are strings on the wire. Coerce the way ``json.dumps`` does,
    so the key hashed is the key a store or export writes."""
    if isinstance(key, str):
        return key
    if key is True:
        return "true"
    if key is False:
        return "false"
    if key is None:
        return "null"
    if isinstance(key, int):
        return int.__repr__(key)
    if isinstance(key, float):
        if math.isnan(key) or math.isinf(key):
            raise ValidationError("NaN and ±Infinity are not permitted as object keys")
        return float.__repr__(key)
    raise TypeError(f"keys must be str, int, float, bool or None, not {type(key).__name__}")


def _utf16_units(key: str) -> bytes:
    # Big-endian UTF-16 bytes compare the way UTF-16 code units do.
    return key.encode("utf-16-be", "surrogatepass")


def _members(value: dict[Any, Any]) -> dict[str, Any]:
    """The object's members under the string keys they have on the wire."""
    if all(type(key) is str for key in value):
        return value
    members: dict[str, Any] = {}
    for raw_key, member in value.items():
        key = _key(raw_key)
        if key in members:
            raise ValidationError(
                f"duplicate object key {key!r} after converting keys to strings "
                "(RFC 8785 §3.1)"
            )
        members[key] = member
    return members


def _sorted_keys(members: dict[str, Any]) -> list[str]:
    """RFC 8785 §3.2.3 — keys in UTF-16 code unit order."""
    if all(key.isascii() for key in members):
        return sorted(members)  # code point order is code unit order here
    return sorted(members, key=_utf16_units)


def _write(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(_string(value))
    elif isinstance(value, int):
        out.append(_integer(value))
    elif isinstance(value, float):
        out.append(_float(value))
    elif isinstance(value, dict):
        members = _members(value)
        out.append("{")
        first = True
        for key in _sorted_keys(members):
            if not first:
                out.append(",")
            first = False
            out.append(_string(key))
            out.append(":")
            _write(members[key], out)
        out.append("}")
    elif isinstance(value, (list, tuple)):
        out.append("[")
        first = True
        for item in value:
            if not first:
                out.append(",")
            first = False
            _write(item, out)
        out.append("]")
    else:
        raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def canonical_bytes(obj: Any) -> bytes:
    """Return the JCS-canonical UTF-8 bytes for ``obj`` (RFC 8785).

    Raises:
        ValidationError: ``obj`` holds a value RFC 8785 excludes — NaN,
            ±Infinity, an integer no double can express, a lone surrogate,
            or keys that collide once converted to strings.
        TypeError: ``obj`` holds a value JSON has no type for.
    """
    out: list[str] = []
    _write(obj, out)
    try:
        return "".join(out).encode("utf-8")
    except UnicodeEncodeError as e:
        raise ValidationError(
            "string data is not expressible as Unicode (lone surrogate); "
            "RFC 8785 §3.2.2.2 requires an error"
        ) from e


def canonical_str(obj: Any) -> str:
    """Return the JCS-canonical JSON string for ``obj`` (RFC 8785)."""
    return canonical_bytes(obj).decode("utf-8")
