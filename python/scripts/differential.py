"""Python half of the cross-language differential test.

Run the whole test from the repository root::

    npm run build && npm run test:differential

``scripts/differential.mjs`` drives it: both implementations write random
ledgers with their real ``Ledger`` class, then each verifies what the other
wrote. That file explains what the random values are aimed at.

On its own::

    python python/scripts/differential.py write <dir> --seed 1 --count 200
    python python/scripts/differential.py verify <dir>

Both print one line of JSON. ``verify`` exits 1 when it finds a problem.

A ledger is verified three ways: the chain as plain dicts (``verify_chain``),
every snapshot against its state hash, and the chain again after a round trip
through the Pydantic models, which is how the README verifies a ledger.
"""

from __future__ import annotations

import argparse
import json
import random
import struct
import sys
from pathlib import Path
from typing import Any

from map import (
    Action,
    CriticResult,
    Ledger,
    LedgerEntry,
    canonical_str,
    state_hash,
    verify_chain,
)

STRINGS = [
    "", "plain", 'with "quotes" and \\ backslash', "line\nbreak\ttab\r\b\f", "\u0000\u0001\u001f",
    "\u007f\u0080\u00ff", "caf\u00e9", "cafe\u0301", "\u4f60\u597d", "\U0001f950", "\U0001d4b3",
    "\u2028\u2029", "\ue000", "\uffff", "\ufb01", "\u20ac", "<script>&amp;</script>", "1e3", " padded ",
]  # fmt: skip

KEYS = [
    "a", "b", "A", "_", "id", "amount", "1", "2", "10", "01", "1.5", "-1", "", " ", "\u00e9", "e\u0301",
    "\u20ac", "\r", "\n", '"', "\\", "\u0080", "\U0001f602", "\ue000", "\ufb33", "\uffff", "__proto__",
    "constructor", "toString", "length",
]  # fmt: skip

TOOLS = ["updatePrice", "issueRefund", "sendWire", "reclassify", "note"]
MODELS = ["critic-small", "critic-large"]

EDGE_NUMBERS: list[int | float] = [
    1e21, 1e-6, 1e-7, 9007199254740992, 9007199254740994, 1e20, 1.2345678901234568e20, 5e-324,
    1.7976931348623157e308, 2.2250738585072014e-308, -0.0, 4.35, 0.1 + 0.2, 100.5, 1e-4, 9.999e-5,
    # Integers past 2^53 that a double holds exactly: in JSON's number domain.
    2**60, 2**64, 10**20, 10**21,
]  # fmt: skip


class Generator:
    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed)
        self.numbers: dict[str, int] = {}
        # Each class is a range where a number serializer can go wrong.
        self.classes = {
            "safeInteger": self._safe_integer,
            "below1e4": lambda: self._decimal(-(5 + self.below(16))) * (1 if self.below(8) else -1),
            "from2to53": lambda: 2**53 + 2 * self.below(2**30),
            "from1e16to1e21": lambda: self._decimal(16 + self.below(5)),
            "from1e21": lambda: self._decimal(21 + self.below(280)),
            "anyDouble": self._any_double,
            "shortDecimal": lambda: round(self.rng.random() * 10 ** self.below(7), self.below(6))
            * (1 if self.below(4) else -1),
            "edge": lambda: self.pick(EDGE_NUMBERS),
        }

    def below(self, n: int) -> int:
        """A random integer in [0, n)."""
        return self.rng.randrange(n)

    def pick(self, items: list[Any]) -> Any:
        return items[self.below(len(items))]

    def _decimal(self, exponent: int) -> float:
        """1 to 17 random significant digits, at the given power of ten."""
        digits = str(1 + self.below(9)) + "".join(
            str(self.below(10)) for _ in range(self.below(17))
        )
        return float(f"{digits[0]}.{digits[1:] or '0'}e{exponent}")

    def _safe_integer(self) -> int:
        return self.pick(
            [0, 1, -1, 255, 2**31, -(2**31), 2**53 - 1, -(2**53 - 1), self.below(2**31),
             -self.below(2**31), self.below(2**53)]
        )  # fmt: skip

    def _any_double(self) -> float:
        while True:
            (value,) = struct.unpack(">d", self.rng.getrandbits(64).to_bytes(8, "big"))
            if value == value and value not in (float("inf"), float("-inf")):
                return float(value)

    def number(self) -> int | float:
        name = self.pick(list(self.classes))
        self.numbers[name] = self.numbers.get(name, 0) + 1
        value: int | float = self.classes[name]()
        return value

    def _code_point(self) -> int:
        match self.below(6):
            case 0:
                return self.below(0x20)  # control
            case 1:
                return 0x20 + self.below(0x5F)  # printable ASCII
            case 2:
                return 0x80 + self.below(0x780)  # two UTF-8 bytes
            case 3:
                return 0x800 + self.below(0xD000)  # BMP below the surrogates
            case 4:
                return 0xE000 + self.below(0x2000)  # BMP above the surrogates
            case _:
                return 0x10000 + self.below(0x100000)  # astral: a surrogate pair in UTF-16

    def _random_string(self) -> str:
        return "".join(chr(self._code_point()) for _ in range(self.below(10)))

    def string(self) -> str:
        return str(self.pick(STRINGS)) if self.below(3) else self._random_string()

    def key(self) -> str:
        return str(self.pick(KEYS)) if self.below(4) else self._random_string()

    def value(self, depth: int) -> Any:
        match self.below(6 if depth <= 0 else 10):
            case 0:
                return None
            case 1:
                return self.below(2) == 0
            case 2 | 3:
                return self.number()
            case 4 | 5:
                return self.string()
            case 6 | 7:
                return self.object(depth - 1)
            case _:
                return [self.value(depth - 1) for _ in range(self.below(5))]

    def object(self, depth: int) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for _ in range(self.below(6)):
            result[self.key()] = self.value(depth)
        # UTF-16 order here is astral, U+E000, U+FB33; code point order is not.
        if self.below(10) == 0:
            for name in ("\ufb33", "\U0001f602", "\ue000"):
                result[name] = self.number()
        return result

    def state(self) -> Any:
        if self.below(8) == 0:
            return None
        state: dict[Any, Any] = dict(self.object(2))
        # Python state can have integer keys; on the wire they are strings.
        if self.below(6) == 0:
            state[100 + self.below(900)] = self.number()
        return state

    def critic(self) -> CriticResult:
        result: dict[str, Any] = {
            "verdict": self.pick(["PASS", "PASS", "CORRECTED", "FLAGGED"]),
            "reason": self.string(),
        }
        if result["verdict"] == "CORRECTED" and self.below(2):
            result["correction"] = {"tool": self.pick(TOOLS), "input": self.object(1)}
        if self.below(2):
            cost: dict[str, Any] = {
                "inputTokens": self.below(100000),
                "outputTokens": self.below(5000),
                "model": self.pick(MODELS),
                "latencyMs": self.below(30000),
            }
            # What a real critic reports: a few millionths of a dollar per token.
            if self.below(4):
                cost["costUsd"] = (
                    cost["inputTokens"] * 3e-7 + cost["outputTokens"] * 1.5e-6
                    if self.below(2)
                    else abs(self._decimal(-(5 + self.below(16))))
                )
            result["cost"] = cost
        return CriticResult.model_validate(result)

    def ledger(self) -> dict[str, Any]:
        ledger = Ledger()
        state = self.state()
        for _ in range(2 + self.below(5)):
            following = self.state()
            action: dict[str, Any] = {"tool": self.pick(TOOLS), "input": self.object(2)}
            output = self.below(6)
            if output == 0:
                action["output"] = None  # null is a value...
            elif output != 1:
                action["output"] = self.value(2)  # ...and 1 leaves the field out
            if self.below(3) == 0:
                action["reversalStrategy"] = self.pick(["COMPENSATE", "RESTORE", "ESCALATE"])
            if action.get("reversalStrategy") == "RESTORE":
                action["capturedState"] = None if self.below(4) == 0 else self.value(2)
            ledger.append(Action(**action), state, following, self.critic())
            state = following
        if self.below(4) == 0:
            ledger.rollback_to(self.pick(ledger.get_entries()).id)
        return ledger.export().model_dump(by_alias=True, exclude_none=True)


def write(directory: Path, seed: int, count: int) -> dict[str, Any]:
    directory.mkdir(parents=True, exist_ok=True)
    generator = Generator(seed)
    entries = 0
    for i in range(count):
        exported = generator.ledger()
        entries += len(exported["entries"])
        # Both of the forms json.dumps writes: \\uXXXX escapes, and raw UTF-8.
        text = json.dumps(exported, ensure_ascii=generator.below(2) == 0)
        (directory / f"ledger-{i:05d}.json").write_text(text, encoding="utf-8")
    return {"written": count, "entries": entries, "numbers": generator.numbers}


def _problems(text: str) -> list[str]:
    found: list[str] = []
    entries: list[dict[str, Any]] = json.loads(text)["entries"]

    chain = verify_chain(entries)
    if not chain["valid"]:
        found.append(f"chain is broken at entry {chain['corruptedAt']}")

    for entry in entries:
        for side, expected in (("before", entry["stateBefore"]), ("after", entry["stateAfter"])):
            if side not in entry["snapshots"]:
                continue  # no snapshot to hold the hash to
            if state_hash(entry["snapshots"][side]) != expected:
                found.append(
                    f"entry {entry['sequence']}: snapshots.{side} does not hash to its state hash"
                )

    # The README's way: into the models, out again, then verify.
    dumped = [
        LedgerEntry.model_validate(entry).model_dump(by_alias=True, exclude_none=True)
        for entry in entries
    ]
    if canonical_str(dumped) != canonical_str(entries):
        found.append("the Pydantic models changed the ledger")
    elif not verify_chain(dumped)["valid"]:
        found.append("the chain is broken after a round trip through the Pydantic models")

    # A verifier that cannot fail proves nothing.
    if not found and entries:
        tampered: list[dict[str, Any]] = json.loads(text)["entries"]
        tampered[0]["critic"]["reason"] += "!"
        if verify_chain(tampered)["valid"]:
            found.append("a tampered copy still verified")
    return found


def verify(directory: Path) -> dict[str, Any]:
    problems: list[str] = []
    files = sorted(directory.glob("*.json"))
    entries = 0
    for path in files:
        text = path.read_text(encoding="utf-8")
        try:
            entries += len(json.loads(text)["entries"])
            found = _problems(text)
        except Exception as error:  # noqa: BLE001 - every failure is a finding here
            found = [f"raised {type(error).__name__}: {error}"]
        problems.extend(f"{path.name}: {problem}" for problem in found)
    return {"verified": len(files), "entries": entries, "problems": problems}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    writer = commands.add_parser("write", help="write random ledgers into a directory")
    writer.add_argument("directory", type=Path)
    writer.add_argument("--seed", type=int, required=True)
    writer.add_argument("--count", type=int, default=200)
    verifier = commands.add_parser("verify", help="verify every ledger in a directory")
    verifier.add_argument("directory", type=Path)
    args = parser.parse_args()

    if args.command == "write":
        print(json.dumps(write(args.directory, args.seed, args.count)))
        return 0
    result = verify(args.directory)
    print(json.dumps(result))
    return 1 if result["problems"] else 0


if __name__ == "__main__":
    sys.exit(main())
