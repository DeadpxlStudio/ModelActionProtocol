"""MAP v0.2 — the rules a second implementation is most likely to get wrong.

The fixtures (``test_v2_conformance.py``) say what a verifier reports about
whole ledgers. These pin the small rules underneath, each with a value taken
from an RFC or from the TypeScript implementation's own tests, so that the
two do not drift: one spelling for a signature, a header and a key, which 32
bytes are a key, and how a ledger id is counted.
"""

from __future__ import annotations

from typing import Any

import pytest

pytest.importorskip("cryptography", reason='MAP v0.2 needs the "v2" extra')

from cryptography.hazmat.primitives.asymmetric.ed25519 import (  # noqa: E402
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

from map.v2 import (  # noqa: E402
    GENESIS_HASH,
    base64url,
    canonical,
    digest,
    from_base64url,
    key_pair_from_seed,
    key_problem,
    shape_problems,
    sign_detached,
    thumbprint,
    verify_detached,
    verify_ledger,
)

# RFC 8037, Appendix A.1 and A.2.
RFC8037 = {
    "kty": "OKP",
    "crv": "Ed25519",
    "d": "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A",
    "x": "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
}
RFC8037_THUMBPRINT = "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k"
ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
NEUTRAL = "01" + "00" * 31


def respell(text: str) -> str:
    """The same bytes to a lenient decoder: the unused bits of the last character changed."""
    return text[:-1] + ALPHABET[ALPHABET.index(text[-1]) ^ 1]


def signed_with_header(header_text: str, payload: str = "payload") -> str:
    """A detached JWS over ``payload`` whose header is exactly ``header_text``, made with the RFC 8037 key."""
    key = Ed25519PrivateKey.from_private_bytes(from_base64url(RFC8037["d"]))
    header = base64url(header_text.encode("utf-8"))
    signing_input = f"{header}.{base64url(payload.encode('utf-8'))}".encode("ascii")
    return f"{header}..{base64url(key.sign(signing_input))}"


# ─── signatures (§6) ────────────────────────────────────────────────────────


def test_the_rfc_8037_seed_gives_the_rfc_8037_key_and_thumbprint() -> None:
    public, private = key_pair_from_seed(from_base64url(RFC8037["d"]))
    assert public == {"kty": "OKP", "crv": "Ed25519", "x": RFC8037["x"]}
    assert private["d"] == RFC8037["d"]
    assert thumbprint(public) == RFC8037_THUMBPRINT


def test_signs_what_the_typescript_implementation_signs() -> None:
    # The same string as the known-answer test in src/__tests__/v2.test.ts.
    # Ed25519 is deterministic, so two implementations give the same bytes.
    sig = sign_detached("MAP v0.2 known-answer test", RFC8037, RFC8037_THUMBPRINT)
    assert sig == (
        "eyJhbGciOiJFZDI1NTE5Iiwia2lkIjoia1ByS19xbXhWV2FZVkE5d3dCRjZJdW8zdlZ6ejdUeEhDVHdYQnlnclM0ayJ9"
        "..Wi9nfCGXLkoMSwAvQ-M4PaJQqZRSaV9A9Q5upwDk9aPKWQMxvwYAVxVeRyQttpp-aZh_KNOCHetZHY41jliiCw"
    )
    assert verify_detached(sig, "MAP v0.2 known-answer test", RFC8037, RFC8037_THUMBPRINT) == (
        True,
        None,
    )


def test_base64url_has_one_spelling() -> None:
    assert from_base64url("QQ") == b"A"
    for text in ("QR", "QQ==", "Q", "QQ=", "Q Q", "Q+Q", "Q/Q"):
        with pytest.raises(ValueError):
            from_base64url(text)


def test_a_signature_or_a_key_spelled_a_second_way_is_refused() -> None:
    good = sign_detached("payload", RFC8037, "k")
    head, _, sig = good.split(".")
    assert verify_detached(good, "payload", RFC8037, "k") == (True, None)

    ok, reason = verify_detached(f"{head}..{respell(sig)}", "payload", RFC8037, "k")
    assert not ok and "not base64url" in str(reason)
    ok, reason = verify_detached(good + "=", "payload", RFC8037, "k")
    assert not ok and "not base64url" in str(reason)

    again = {**RFC8037, "x": respell(RFC8037["x"])}
    ok, reason = verify_detached(good, "payload", again, "k")
    assert not ok and "could not be used" in str(reason)


@pytest.mark.parametrize("alg", ["Ed25519", "EdDSA"])
def test_the_two_headers_the_specification_allows(alg: str) -> None:
    kid = "k\u00e9\U0001f511"
    sig = signed_with_header(f'{{"alg":"{alg}","kid":"{kid}"}}')
    assert verify_detached(sig, "payload", RFC8037, kid) == (True, None)


# Each is signed with the right key over the header as written, so only the
# header's spelling is wrong. A verifier that parsed the header would take
# most of them, and two parsers would not take the same ones.
@pytest.mark.parametrize(
    "header",
    [
        '{"alg":"Ed25519","kid":"k","typ":"JWT"}',
        '{"kid":"k","alg":"Ed25519"}',
        '{"alg":"Ed25519", "kid":"k"}',
        '{"alg":"Ed25519","kid":"k"}\n',
        '{"alg":"Ed2551\\u0039","kid":"k"}',
        '{"alg":"none","alg":"Ed25519","kid":"k"}',
        '{"alg":"Ed25519","kid":"k","n":1' + "0" * 4999 + "}",
        '{"alg":"Ed25519","kid":"k","n":' + "[" * 2000 + "]" * 2000 + "}",
        '\ufeff{"alg":"Ed25519","kid":"k"}',
        '{"alg":"Ed25519","kid":"k","n":NaN}',
        '{"alg":"ES256","kid":"k"}',
        '{"alg":"none","kid":"k"}',
        '{"alg":"Ed25519","kid":"other"}',
        '{"alg":"Ed25519","kid":"k","crit":["b64"]}',
        '["Ed25519"]',
    ],
    ids=[
        "a third member",
        "members in another order",
        "white space",
        "a line end after it",
        "an escape where a letter would do",
        "alg twice, the right one last",
        "a member of five thousand digits",
        "a member nested two thousand deep",
        "a byte order mark",
        "NaN",
        "another algorithm",
        "alg none",
        "another kid",
        "crit",
        "not an object",
    ],
)
def test_a_header_spelled_any_other_way_is_refused(header: str) -> None:
    ok, reason = verify_detached(signed_with_header(header), "payload", RFC8037, "k")
    assert not ok
    assert reason is not None and ("header" in reason or "alg" in reason)


# ─── keys (§7) ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "key",
    [
        # RFC 8032 §7.1: tests 1, 2, 3 and SHA(abc)
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
        "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
        # the base point: y = 4/5
        "5866666666666666666666666666666666666666666666666666666666666666",
    ],
)
def test_takes_a_real_key(key: str) -> None:
    assert key_problem(bytes.fromhex(key)) is None


def test_takes_every_key_this_platform_generates() -> None:
    assert key_problem(from_base64url(RFC8037["x"])) is None
    for _ in range(20):
        assert key_problem(Ed25519PrivateKey.generate().public_key().public_bytes_raw()) is None


# The eight points of small order, with the encodings a lenient decoder also
# takes for them. The two of order 8 are the values libsodium lists.
@pytest.mark.parametrize(
    ("key", "reason"),
    [
        (NEUTRAL, "prime order"),
        ("ec" + "ff" * 30 + "7f", "prime order"),
        ("00" * 32, "prime order"),
        ("00" * 31 + "80", "prime order"),
        ("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "prime order"),
        ("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85", "prime order"),
        ("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "prime order"),
        ("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa", "prime order"),
        ("01" + "00" * 30 + "80", "canonical encoding"),
        ("ee" + "ff" * 30 + "7f", "canonical encoding"),
        ("ed" + "ff" * 30 + "7f", "canonical encoding"),
        ("02" + "00" * 31, "canonical encoding"),
        ("00" * 31, "32 bytes"),
        ("00" * 33, "32 bytes"),
    ],
    ids=[
        "the neutral element (order 1)",
        "y = -1 (order 2)",
        "y = 0 (order 4)",
        "y = 0, the other sign (order 4)",
        "a point of order 8",
        "a point of order 8, the other sign",
        "the other point of order 8",
        "the other point of order 8, the other sign",
        "the neutral element with the sign of x set",
        "the neutral element spelled y = p + 1",
        "y = 0 spelled y = p",
        "y = 2, which is not on the curve",
        "31 bytes",
        "33 bytes",
    ],
)
def test_refuses_what_is_not_a_key(key: str, reason: str) -> None:
    assert reason in str(key_problem(bytes.fromhex(key)))


def test_refuses_a_key_that_is_a_real_key_plus_a_point_of_small_order() -> None:
    # (x, y) plus (0, -1), the point of order 2, is (-x, -y). The sum is on
    # the curve and not of small order; it is outside the prime-order
    # subgroup, and a check that refused only small orders would take it.
    real = Ed25519PrivateKey.from_private_bytes(bytes(range(32))).public_key().public_bytes_raw()
    assert key_problem(real) is None
    field = 2**255 - 19
    y = int.from_bytes(real, "little") & ((1 << 255) - 1)
    sign = real[31] >> 7
    mixed = ((field - y) | ((1 - sign) << 255)).to_bytes(32, "little")
    assert "prime order" in str(key_problem(mixed))


def test_a_key_of_small_order_does_not_sign_a_ledger() -> None:
    # Under the neutral element, R = the neutral element and S = 0 satisfy the
    # verification equation for every message, so this one signature "signs"
    # any entry at all. The library takes it; the verifier must not.
    actor = {"id": "controller@example.com", "type": "human", "kid": "weak"}
    entry: dict[str, Any] = {
        "v": "0.2",
        "ledger": "forged",
        "sequence": 0,
        "parentHash": GENESIS_HASH,
        "timestamp": "2027-02-01T09:00:00.000Z",
        "kind": "HEAD",
        "actor": actor,
        "lineage": [actor["id"]],
        "body": {},
    }
    assert shape_problems(entry) == []
    header = base64url(canonical({"alg": "Ed25519", "kid": "weak"}).encode("utf-8"))
    signature = bytes.fromhex(NEUTRAL + "00" * 32)
    record = {"entry": entry, "hash": digest(entry), "sig": f"{header}..{base64url(signature)}"}

    universal = Ed25519PublicKey.from_public_bytes(bytes.fromhex(NEUTRAL))
    for payload in (canonical(entry), "anything at all"):
        signing_input = f"{header}.{base64url(payload.encode('utf-8'))}".encode("ascii")
        universal.verify(signature, signing_input)  # raises if the library refuses it

    keys = {
        "keys": [
            {
                "kid": "weak",
                "actor": {"id": actor["id"], "type": "human"},
                "jwk": {"kty": "OKP", "crv": "Ed25519", "x": base64url(bytes.fromhex(NEUTRAL))},
            }
        ]
    }
    result = verify_ledger(
        {"protocol": "map", "version": "0.2.0", "ledger": "forged", "records": [record]}, keys
    )
    assert result["result"] == "broken"
    assert [(f["check"], f["sequence"]) for f in result["failures"]] == [("signature", 0)]
    assert "binds nobody" in result["failures"][0]["message"]


# ─── shape (§3) ─────────────────────────────────────────────────────────────


def _head(ledger: str) -> dict[str, Any]:
    return {
        "v": "0.2",
        "ledger": ledger,
        "sequence": 0,
        "parentHash": GENESIS_HASH,
        "timestamp": "2027-02-01T09:00:00.000Z",
        "kind": "HEAD",
        "actor": {"id": "a", "type": "agent", "kid": "k"},
        "lineage": ["a"],
        "body": {},
    }


def test_a_ledger_id_is_counted_in_code_points() -> None:
    # U+1F4D2 is one code point and two UTF-16 units: 128 of them is a
    # ledger id here and in TypeScript, and 129 is not.
    assert shape_problems(_head("\U0001f4d2" * 128)) == []
    assert shape_problems(_head("x" * 128)) == []
    assert any("ledger" in problem for problem in shape_problems(_head("\U0001f4d2" * 129)))
    assert any("ledger" in problem for problem in shape_problems(_head("x" * 129)))
    assert any("ledger" in problem for problem in shape_problems(_head("")))


def test_a_whole_number_is_a_whole_number_however_it_is_spelled() -> None:
    # JSON has one kind of number. 0.0 is the sequence 0, as it is to a
    # reader with only doubles, and it hashes to the same digest.
    spelled = {**_head("x"), "sequence": 0.0}
    assert shape_problems(spelled) == []
    assert digest(spelled) == digest(_head("x"))
    assert any("sequence" in problem for problem in shape_problems({**_head("x"), "sequence": 0.5}))
    assert any(
        "sequence" in problem for problem in shape_problems({**_head("x"), "sequence": True})
    )
    assert any(
        "sequence" in problem for problem in shape_problems({**_head("x"), "sequence": 2**53})
    )
