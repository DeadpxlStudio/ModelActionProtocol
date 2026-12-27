"""MAP v0.2 (draft) — signed records across ledgers.

    from map.v2 import verify_workstream

The specification is spec/SPEC-v0.2-draft.md. It is a draft: the format can
still change, and a v0.2 ledger written today may not verify under the final
text. v0.1 (``import map``) is unaffected and does not need this subpackage
or its dependency.

Needs the ``cryptography`` package: ``pip install "model-action-protocol[v2]"``.
"""

from .read import MAX_TEXT_DEPTH, read_json
from .record import (
    GENESIS_HASH,
    KINDS,
    MAP_V2_VERSION,
    MAX_DEPTH,
    canonical,
    digest,
    key_set_problems,
    record_problems,
    shape_problems,
    uncanonical,
)
from .sign import (
    base64url,
    from_base64url,
    generate_key_pair,
    key_pair_from_seed,
    key_problem,
    sign_detached,
    thumbprint,
    verify_detached,
)
from .verify import verify_ledger, verify_workstream

__all__ = [
    "GENESIS_HASH",
    "KINDS",
    "MAP_V2_VERSION",
    "MAX_DEPTH",
    "MAX_TEXT_DEPTH",
    "base64url",
    "canonical",
    "digest",
    "from_base64url",
    "generate_key_pair",
    "key_pair_from_seed",
    "key_problem",
    "key_set_problems",
    "read_json",
    "record_problems",
    "shape_problems",
    "sign_detached",
    "thumbprint",
    "uncanonical",
    "verify_detached",
    "verify_ledger",
    "verify_workstream",
]
