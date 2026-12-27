"""MAP v0.2 — signatures (spec/SPEC-v0.2-draft.md §6, §7).

An entry is signed with Ed25519, carried as a JSON Web Signature in the
compact serialization with detached content (RFC 7515, Appendix F)::

    BASE64URL(header) || ".." || BASE64URL(signature)

The payload is not in the string. It is the canonical JSON of the entry,
which the verifier rebuilds from the entry itself.

Ed25519 comes from the ``cryptography`` package, which MAP does not need for
v0.1. Install it with ``pip install "model-action-protocol[v2]"``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from typing import Any

from ..core.canonical import canonical_str

try:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PrivateKey,
        Ed25519PublicKey,
    )
except ModuleNotFoundError as error:  # pragma: no cover - exercised only without the extra
    raise ModuleNotFoundError(
        "MAP v0.2 signs with Ed25519 and needs the 'cryptography' package: "
        'pip install "model-action-protocol[v2]"'
    ) from error

# A public or private Ed25519 key as a JSON Web Key (RFC 8037): a dict with
# "kty": "OKP", "crv": "Ed25519", "x", and for a private key "d".
Jwk = dict[str, Any]

_BASE64URL = re.compile(r"[A-Za-z0-9_-]*")


def base64url(data: bytes) -> str:
    """RFC 7515 §2: base64url with no padding."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def from_base64url(text: str) -> bytes:
    """Decode base64url without padding.

    Strict (RFC 4648 §3.5): the bits the last character does not use are
    zero, so one sequence of bytes has one spelling and a signature cannot be
    written a second way.
    """
    if not isinstance(text, str) or not _BASE64URL.fullmatch(text) or len(text) % 4 == 1:
        raise ValueError("not base64url")
    data = base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))
    if base64url(data) != text:
        raise ValueError("not canonical base64url")
    return data


def key_pair_from_seed(seed: bytes) -> tuple[Jwk, Jwk]:
    """The (public, private) key pair a 32-byte seed stands for (RFC 8032 §5.1.5).

    The same seed gives the same key in every implementation, which is what
    fixtures need. Whoever knows the seed holds the key.
    """
    if len(seed) != 32:
        raise ValueError("MAP: an Ed25519 seed is 32 bytes")
    private = Ed25519PrivateKey.from_private_bytes(seed)
    public: Jwk = {
        "kty": "OKP",
        "crv": "Ed25519",
        "x": base64url(private.public_key().public_bytes_raw()),
    }
    return public, {**public, "d": base64url(seed)}


def generate_key_pair() -> tuple[Jwk, Jwk]:
    """A new (public, private) Ed25519 key pair as JWKs."""
    return key_pair_from_seed(Ed25519PrivateKey.generate().private_bytes_raw())


def thumbprint(jwk: Jwk) -> str:
    """The JWK thumbprint of a key (RFC 7638): the recommended ``kid``."""
    text = canonical_str({"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"]})
    return base64url(hashlib.sha256(text.encode("utf-8")).digest())


# ─── which 32 bytes are a key (§7) ──────────────────────────────────────────
#
# Not every 32 bytes that a library will take as an Ed25519 public key can
# bind a signer. Under a point of small order, one fixed signature verifies
# for every message: R the neutral element and S zero. Whoever is given such
# a key can "sign" anything, and whoever registered it can deny everything.
# §7 allows one kind of key: the canonical encoding of a point of the
# prime-order subgroup, other than the neutral element. Every key an honest
# generator makes is one. The arithmetic is RFC 8032 §5.1.

_FIELD = 2**255 - 19
_GROUP_ORDER = 2**252 + 27742317777372353535851937790883648493
_CURVE_D = -121665 * pow(121666, -1, _FIELD) % _FIELD
_SQRT_MINUS_ONE = pow(2, (_FIELD - 1) // 4, _FIELD)

# A point in extended coordinates: x = X/Z, y = Y/Z, xy = T/Z.
_Point = tuple[int, int, int, int]
_NEUTRAL: _Point = (0, 1, 1, 0)


def _decode_point(data: bytes) -> _Point | None:
    """RFC 8032 §5.1.3, and strict about it: the point 32 bytes canonically encode."""
    y = int.from_bytes(data, "little")
    sign = y >> 255
    y &= (1 << 255) - 1
    if y >= _FIELD:
        return None  # the same point has a smaller spelling
    y_squared = y * y % _FIELD
    u = (y_squared - 1) % _FIELD
    v = (_CURVE_D * y_squared + 1) % _FIELD
    x = u * pow(v, 3, _FIELD) * pow(u * pow(v, 7, _FIELD), (_FIELD - 5) // 8, _FIELD) % _FIELD
    check = v * x * x % _FIELD
    if check == -u % _FIELD:
        x = x * _SQRT_MINUS_ONE % _FIELD
    elif check != u:
        return None  # no x: not on the curve
    if x == 0 and sign == 1:
        return None  # zero has one sign
    if x & 1 != sign:
        x = -x % _FIELD
    return (x, y, 1, x * y % _FIELD)


def _add_points(p: _Point, q: _Point) -> _Point:
    """RFC 8032 §5.1.4. The formulas are complete: they also double."""
    a = (p[1] - p[0]) * (q[1] - q[0]) % _FIELD
    b = (p[1] + p[0]) * (q[1] + q[0]) % _FIELD
    c = p[3] * 2 * _CURVE_D * q[3] % _FIELD
    d = p[2] * 2 * q[2] % _FIELD
    e, f, g, h = b - a, d - c, d + c, b + a
    return (e * f % _FIELD, g * h % _FIELD, f * g % _FIELD, e * h % _FIELD)


def _multiply(scalar: int, point: _Point) -> _Point:
    result = _NEUTRAL
    doubled = point
    while scalar > 0:
        if scalar & 1:
            result = _add_points(result, doubled)
        doubled = _add_points(doubled, doubled)
        scalar >>= 1
    return result


def _is_neutral(p: _Point) -> bool:
    return p[0] == 0 and p[1] == p[2]


def key_problem(data: bytes) -> str | None:
    """§7 — why 32 bytes are not a key a signer can be bound to, or ``None``."""
    if len(data) != 32:
        return "an Ed25519 public key is 32 bytes"
    point = _decode_point(data)
    if point is None:
        return "it is not the canonical encoding of a point of the curve"
    if _is_neutral(point) or not _is_neutral(_multiply(_GROUP_ORDER, point)):
        return "it is not a point of prime order, so a signature under it binds nobody"
    return None


# A key set names few keys and a ledger holds many records: each key is examined once.
_examined: dict[str, str | None] = {}


def _signing_input(header: str, payload: str) -> bytes:
    return f"{header}.{base64url(payload.encode('utf-8'))}".encode("ascii")


def _spelled_header(alg: str, kid: str) -> str:
    """§6 — the one header a signature may have for a name of the algorithm."""
    return base64url(canonical_str({"alg": alg, "kid": kid}).encode("utf-8"))


def _header_problem(header_part: str, kid: str) -> str:
    """Why a header is refused, for the person who reads the finding.

    Nothing here decides anything: the header was already refused for not
    being spelled the one way §6 allows.
    """
    try:
        header = json.loads(
            from_base64url(header_part).decode("utf-8"), parse_constant=_no_constants
        )
    except (ValueError, RecursionError):
        return "header or signature is not base64url-encoded"
    if not isinstance(header, dict):
        return "header is not a JSON object"
    if "crit" in header or "b64" in header:
        return "header carries crit or b64, which MAP does not allow"
    alg = header.get("alg")
    if not isinstance(alg, str) or alg not in ("Ed25519", "EdDSA"):
        return f"alg {json.dumps(alg)} is not Ed25519"
    header_kid = header.get("kid")
    if not isinstance(header_kid, str) or header_kid != kid:
        return "header kid differs from the entry's actor.kid"
    return (
        "header is not the canonical JSON of alg and kid: "
        "it holds something else, or is spelled another way"
    )


def sign_detached(payload: str, private_jwk: Jwk, kid: str) -> str:
    """Sign ``payload`` (the canonical JSON of an entry); return the detached JWS.

    The header is canonical JSON, so two writers produce the same string.
    """
    key = Ed25519PrivateKey.from_private_bytes(from_base64url(private_jwk["d"]))
    header = _spelled_header("Ed25519", kid)
    return f"{header}..{base64url(key.sign(_signing_input(header, payload)))}"


def _no_constants(name: str) -> Any:
    # json.loads reads NaN and Infinity, which are not JSON. A header that
    # holds one is refused, as it is by every strict parser.
    raise ValueError(f"{name} is not JSON")


def _is_public_jwk(jwk: Any) -> bool:
    return (
        isinstance(jwk, dict)
        and jwk.get("kty") == "OKP"
        and jwk.get("crv") == "Ed25519"
        and isinstance(jwk.get("x"), str)
    )


def verify_detached(sig: Any, payload: str, public_jwk: Any, kid: str) -> tuple[bool, str | None]:
    """Verify a detached JWS over ``payload``, requiring the header to name ``kid``.

    Returns ``(True, None)`` or ``(False, reason)``. Never raises: a malformed
    signature is a failed one.
    """
    parts = sig.split(".") if isinstance(sig, str) else []
    if len(parts) != 3 or parts[1] != "":
        return False, "not a detached compact JWS (header..signature)"
    header_part, _, signature_part = parts

    # §6 — a header has one spelling for each name of the algorithm, and it is
    # compared as text. A verifier that parsed it would be one more JSON
    # reader, and JSON readers differ: one takes a member of five thousand
    # digits and another does not, so one signature would verify here and
    # fail there. RFC 9864 registers "Ed25519" and deprecates "EdDSA"
    # (RFC 8037); both are accepted, since the key fixes the curve either way.
    try:
        spelled = header_part in (_spelled_header("Ed25519", kid), _spelled_header("EdDSA", kid))
    except (TypeError, ValueError):
        spelled = False  # a kid with no canonical form names no header
    if not spelled:
        return False, _header_problem(header_part, kid)
    try:
        signature = from_base64url(signature_part)
    except ValueError:
        return False, "header or signature is not base64url-encoded"
    if not _is_public_jwk(public_jwk):
        return False, "key is not an Ed25519 public JWK"
    if len(signature) != 64:
        return False, "signature is not 64 bytes"

    encoded = public_jwk["x"]
    try:
        key_bytes = from_base64url(encoded)
    except ValueError:
        return False, "key could not be used: x is not base64url-encoded"
    if encoded not in _examined:
        if len(_examined) >= 4096:
            _examined.clear()
        _examined[encoded] = key_problem(key_bytes)
    problem = _examined[encoded]
    if problem is not None:
        return False, f"key could not be used: {problem}"
    try:
        key = Ed25519PublicKey.from_public_bytes(key_bytes)
    except ValueError as error:  # pragma: no cover - key_problem has already said no
        return False, f"key could not be used: {error}"
    try:
        key.verify(signature, _signing_input(header_part, payload))
    except InvalidSignature:
        return False, "signature does not match the entry"
    return True, None


__all__ = [
    "Jwk",
    "base64url",
    "from_base64url",
    "generate_key_pair",
    "key_pair_from_seed",
    "key_problem",
    "sign_detached",
    "thumbprint",
    "verify_detached",
]
