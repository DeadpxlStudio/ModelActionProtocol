"""MAP wire-format models — Pydantic v2.

Conforms to SPEC.md §4. The wire dump is
``model_dump(by_alias=True, exclude_none=True)``: an optional field that is
absent is left out, never written as ``null`` (SPEC.md §5.1).

Four fields hold "any JSON value" (SPEC.md §4.6, §4.9): ``Action.output``,
``Action.capturedState``, ``LedgerSnapshots.before`` and
``LedgerSnapshots.after``. JSON ``null`` is one of those values, and an
action whose output is ``null`` hashes differently from an action with no
output. So for these four, set and unset are kept apart in every dump,
whatever its options:

- ``None`` that was passed in, or read from a ledger, is written as ``null``.
- A field that was never set is left out.

Without the first, a ledger holding ``"output": null`` (the frozen fixture
``flagged-halt.json`` has one) changed its hash on the way through these
models. Without the second, a plain ``model_dump()`` wrote ``None`` for an
output nobody set, and reading it back turned "no output" into ``null``.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializationInfo,
    SerializerFunctionWrapHandler,
    model_serializer,
)

# ─── Constants ──────────────────────────────────────────────────────────────

GENESIS_HASH: str = "0" * 64

# ─── Base config ────────────────────────────────────────────────────────────

_CONFIG = ConfigDict(extra="forbid", populate_by_name=True)



def _keep_set_and_unset_apart(
    model: BaseModel,
    handler: SerializerFunctionWrapHandler,
    info: SerializationInfo,
    names: tuple[str, ...],
) -> dict[str, Any]:
    """Dump ``model`` so that ``names`` read back exactly as they are.

    For a field whose type is "any JSON value", ``None`` that was set is the
    value ``null`` and belongs in the dump; ``None`` that is only the default
    means "absent" and does not. Pydantic's own options cannot say that:
    ``exclude_none`` and ``exclude_defaults`` drop both, and a plain dump
    writes both.
    """
    data: dict[str, Any] = handler(model)
    if not isinstance(model, BaseModel):
        # ``model_construct`` and ``model_copy(update=...)`` skip validation,
        # so the field can hold a plain dict. It has no record of what was
        # set; dump it as Pydantic would have.
        return data
    excluded = info.exclude or ()
    included = info.include
    keep: set[str] = set()
    drop: set[str] = set()
    for name in names:
        if getattr(model, name) is not None:
            continue
        if name not in model.model_fields_set:
            drop.add(name)
        elif name not in excluded and (included is None or name in included):
            keep.add(name)
    if not (keep - data.keys()) and not (drop & data.keys()):
        return data
    # Rebuild in declaration order, so the dump reads as it always has.
    return {
        name: data.get(name)
        for name in type(model).model_fields
        if (name in data or name in keep) and name not in drop
    }


# ─── Verdicts and statuses ──────────────────────────────────────────────────

CriticVerdict = Literal["PASS", "CORRECTED", "FLAGGED"]
ReversalStrategy = Literal["COMPENSATE", "RESTORE", "ESCALATE"]
LedgerEntryStatus = Literal["ACTIVE", "ROLLED_BACK"]
ApprovalStatus = Literal["pending", "approved", "rejected"]

# ─── Critic ─────────────────────────────────────────────────────────────────


class CriticCost(BaseModel):
    model_config = _CONFIG

    inputTokens: int = Field(ge=0)
    outputTokens: int = Field(ge=0)
    model: str
    latencyMs: int = Field(ge=0)
    costUsd: float | None = None


class CriticCorrection(BaseModel):
    model_config = _CONFIG

    tool: str
    input: dict[str, Any]


class CriticResult(BaseModel):
    model_config = _CONFIG

    verdict: CriticVerdict
    reason: str
    correction: CriticCorrection | None = None
    cost: CriticCost | None = None


# ─── Reversal ───────────────────────────────────────────────────────────────


class CompensatingAction(BaseModel):
    model_config = _CONFIG

    tool: str
    inputMapping: dict[str, str]


class Reversal(BaseModel):
    """SPEC.md §4.5 — reversal schema for an action.

    Renamed from ``ReversalSchema`` for the Python public surface (see
    DESIGN.md §5). The wire format key remains ``reversalStrategy``.
    """

    model_config = _CONFIG

    strategy: ReversalStrategy
    compensatingAction: CompensatingAction | None = None
    captureMethod: str | None = None
    approver: str | None = None
    description: str | None = None


# Back-compat alias for the spec's exact name.
ReversalSchema = Reversal


# ─── Action ─────────────────────────────────────────────────────────────────


class Action(BaseModel):
    """SPEC.md §4.6 ActionRecord — the unit of work captured in a ledger entry."""

    model_config = _CONFIG

    tool: str
    input: dict[str, Any]
    output: Any = None
    reversalStrategy: ReversalStrategy | None = None
    capturedState: Any = None

    # No return annotation, on purpose: with one, Pydantic would publish it as
    # this model's JSON schema in serialization mode, in place of the fields.
    @model_serializer(mode="wrap")
    def _wire(  # type: ignore[no-untyped-def]
        self, handler: SerializerFunctionWrapHandler, info: SerializationInfo
    ):
        return _keep_set_and_unset_apart(self, handler, info, ("output", "capturedState"))


# Back-compat alias for the spec's exact name.
ActionRecord = Action


# ─── Snapshots ──────────────────────────────────────────────────────────────


class LedgerSnapshots(BaseModel):
    model_config = _CONFIG

    before: Any = None
    after: Any = None

    # No return annotation: see ``Action._wire``.
    @model_serializer(mode="wrap")
    def _wire(  # type: ignore[no-untyped-def]
        self, handler: SerializerFunctionWrapHandler, info: SerializationInfo
    ):
        return _keep_set_and_unset_apart(self, handler, info, ("before", "after"))


# ─── Ledger entry ───────────────────────────────────────────────────────────


class LedgerEntry(BaseModel):
    """SPEC.md §4.9 — a single ledger entry."""

    model_config = _CONFIG

    id: str
    sequence: int = Field(ge=0)
    timestamp: str
    action: Action
    stateBefore: str
    stateAfter: str
    snapshots: LedgerSnapshots
    parentHash: str
    hash: str
    critic: CriticResult
    status: LedgerEntryStatus = "ACTIVE"
    approval: ApprovalStatus | None = None
    agentId: str | None = None
    parentEntryId: str | None = None
    lineage: list[str] | None = None
    stateVersion: int | None = None


# ─── Multi-agent (carried, not enforced) ────────────────────────────────────


class AgentIdentity(BaseModel):
    model_config = _CONFIG

    agentId: str
    ownerId: str
    ownerDomain: str
    capabilities: list[str]
    credentialHash: str


class AuthorizationGrant(BaseModel):
    model_config = _CONFIG

    id: str
    timestamp: str
    grantor: AgentIdentity
    grantee: AgentIdentity
    scope: list[str]
    constraints: dict[str, Any]
    expiresAt: str | None = None
    parentGrantId: str | None = None
    revoked: bool | None = None
    hash: str


class AgentLifecycle(BaseModel):
    model_config = _CONFIG

    agentId: str
    parentAgentId: str | None = None
    spawnedAt: str
    terminatedAt: str | None = None
    purpose: str
    isEphemeral: bool
    childAgentIds: list[str]


# ─── Audit export envelope (SPEC.md §8) ─────────────────────────────────────


class LedgerStats(BaseModel):
    model_config = _CONFIG

    total: int
    committed: int
    rolledBack: int
    corrections: int
    flags: int


class LedgerExport(BaseModel):
    model_config = _CONFIG

    protocol: Literal["map"] = "map"
    version: str
    entries: list[LedgerEntry]
    stats: LedgerStats


# ─── Helper ─────────────────────────────────────────────────────────────────


def to_jsonable(model: BaseModel) -> dict[str, Any]:
    """The wire dump, used for hashing and export — by_alias, exclude_none.

    The wire format spec (§5.1) requires absent optional fields to be
    omitted. This helper centralizes the dump configuration. An explicit
    ``null`` in an "any JSON value" field is kept; see the module docstring.
    """
    return model.model_dump(by_alias=True, exclude_none=True)
