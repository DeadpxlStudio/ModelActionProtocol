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


def _signing_input(header: str, payload: str) -> bytes:
    return f"{header}.{base64url(payload.encode('utf-8'))}".encode("ascii")


def sign_detached(payload: str, private_jwk: Jwk, kid: str) -> str:
    """Sign ``payload`` (the canonical JSON of an entry); return the detached JWS.

    The header is canonical JSON, so two writers produce the same string.
    """
    key = Ed25519PrivateKey.from_private_bytes(from_base64url(private_jwk["d"]))
    header = base64url(canonical_str({"alg": "Ed25519", "kid": kid}).encode("utf-8"))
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

    try:
        header = json.loads(
            from_base64url(header_part).decode("utf-8"), parse_constant=_no_constants
        )
        signature = from_base64url(signature_part)
    except (ValueError, RecursionError):
        return False, "header or signature is not base64url-encoded"
    if not isinstance(header, dict):
        return False, "header is not a JSON object"
    if "crit" in header or "b64" in header:
        return False, "header carries crit or b64, which MAP does not allow"
    # RFC 9864 registers "Ed25519" and deprecates "EdDSA" (RFC 8037); accept
    # both, since the key fixes the curve either way.
    alg = header.get("alg")
    if not isinstance(alg, str) or alg not in ("Ed25519", "EdDSA"):
        return False, f"alg {json.dumps(alg)} is not Ed25519"
    header_kid = header.get("kid")
    if not isinstance(header_kid, str) or header_kid != kid:
        return False, "header kid differs from the entry's actor.kid"
    if not _is_public_jwk(public_jwk):
        return False, "key is not an Ed25519 public JWK"
    if len(signature) != 64:
        return False, "signature is not 64 bytes"

    try:
        key = Ed25519PublicKey.from_public_bytes(from_base64url(public_jwk["x"]))
    except ValueError as error:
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
    "sign_detached",
    "thumbprint",
    "verify_detached",
]
