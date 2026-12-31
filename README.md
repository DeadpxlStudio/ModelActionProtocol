# Model Action Protocol (MAP)

**Cryptographic provenance, self-healing critique, and state rollback for autonomous AI agents.**

MCP gave Claude the hands. MAP gives Claude the receipt.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Spec v0.1](https://img.shields.io/badge/spec-v0.1.0%20frozen-blue.svg)](spec/SPEC.md)
[![PyPI](https://img.shields.io/pypi/v/model-action-protocol?label=PyPI&color=informational)](https://pypi.org/project/model-action-protocol/)
[![npm](https://img.shields.io/npm/v/@model-action-protocol/core?label=npm&color=informational)](https://www.npmjs.com/package/@model-action-protocol/core)
[![CI](https://github.com/DeadpxlStudio/ModelActionProtocol/actions/workflows/ci.yml/badge.svg)](https://github.com/DeadpxlStudio/ModelActionProtocol/actions/workflows/ci.yml)
[![JCS RFC 8785](https://img.shields.io/badge/canonicalization-JCS%20RFC%208785-purple.svg)](https://www.rfc-editor.org/rfc/rfc8785)

> **MAP v0.1 spec is frozen.** Wire format, JCS canonicalization, and conformance fixtures are immutable at [spec v0.1.0](spec/SPEC.md). Two reference implementations conform: TypeScript (`@model-action-protocol/core`, npm) and Python (`model-action-protocol`, PyPI). A ledger written in either language verifies in the other, for the values RFC 8785 covers. Three things hold them to that: 6 frozen fixtures, a shared set of [RFC 8785 vectors](spec/vectors/v0.1/canonicalization.json), and a differential test in CI where each implementation verifies random ledgers the other just wrote.

> **What v0.1 is.** A tamper-evident log of one agent's actions, with a critic and rollback. **What it isn't yet:** nothing is signed, and who acted, when, and who approved sit outside the hash ([spec §6.2](spec/SPEC.md)). Multi-agent identity and human approval are data shapes in v0.1, not features; sections 5 and 6 below say exactly where the line is, and the [roadmap](ROADMAP.md) says what comes next. A [v0.2 working draft](#v02-draft-a-workstream-of-several-agents) signs every entry and checks the handoffs between agents' ledgers.

---

## Try it in 30 seconds

Paste your agent's ledger into the **MAP Verifier** and see what happened — every action, every critic verdict, every state diff, with chain integrity verified end-to-end.

**Web verifier:** [`verify.modelactionprotocol.org`](https://verify.modelactionprotocol.org)

**CLI** (Node 20 or later):
```bash
npx @model-action-protocol/cli verify ./agent.ledger.json
# or pipe a ledger from your agent:
your-agent | jq '.ledger' | npx @model-action-protocol/cli verify -
# no ledger yet? the specification has one:
curl -sL https://raw.githubusercontent.com/DeadpxlStudio/ModelActionProtocol/main/spec/fixtures/v0.1/pass-only-3-actions.json | npx @model-action-protocol/cli verify -
```

Don't have a ledger yet? [Try the conformance sample](https://verify.modelactionprotocol.org/?url=https://raw.githubusercontent.com/DeadpxlStudio/ModelActionProtocol/main/spec/fixtures/v0.1/pass-only-3-actions.json) — or [a tampered version](https://verify.modelactionprotocol.org/?url=https://raw.githubusercontent.com/DeadpxlStudio/ModelActionProtocol/main/apps/verifier/public/sample-tampered.ledger.json) (can you spot the corruption?).

---

## Repo layout

Workspace monorepo. Two reference implementations of the spec, plus the verifier wedge:

| Path | What it is | Published as |
|---|---|---|
| `spec/` | Frozen v0.1 wire-format spec, 6 conformance fixtures, canonicalization vectors; the v0.2 working draft, its fixtures and vectors | — (canonical) |
| `src/` (root) | TS reference impl — `MAP` class, ledger, critic, tool builders. `src/v2/`: the v0.2 draft's signed ledger and verifier | `@model-action-protocol/core` (npm); the draft as `@model-action-protocol/core/v2` |
| `python/` | Python reference impl — `Map` orchestrator, ledger, critic, reverser registry. `map.v2`: the v0.2 draft's verifier | `model-action-protocol` (PyPI) |
| `packages/cli/` | `map verify` CLI | `@model-action-protocol/cli` (npm) |
| `apps/verifier/` | Hosted web verifier (Next.js) | runs at `verify.modelactionprotocol.org` |
| `examples/tools-stripe/` | Reference tool integration | — |
| `scripts/generate-fixtures.ts` | Regenerates the v0.1 conformance fixtures (run once at freeze) | — |
| `scripts/differential.mjs`, `python/scripts/differential.py` | Cross-language differential test: each implementation verifies random ledgers the other writes (`npm run test:differential`) | — |
| `scripts/differential-v2.mjs`, `python/scripts/differential_v2.py` | The same for v0.2 workstreams: both verifiers check random and damaged workstreams and must agree on every finding (`npm run test:differential-v2`) | — |
| `python/scripts/mutate_v2.py` | Checks the v0.2 differential: seeds bugs into the Python verifier one at a time and reports any the differential misses (about 20 minutes with four jobs; not run in CI) | — |

```bash
# install TS workspaces (core + cli + verifier)
npm install

# build core + cli
npm run build && npm run build:cli

# run the verifier locally on http://localhost:4040
npm run dev:verifier
```

---

## The Problem

AI agents are entering Phase 3: **autonomous execution.** They schedule reasoning, call tools, execute multi-step processes, and verify their own results — all without a human in the loop.

But there's no liability shield.

| Phase | Era | Who's Responsible? |
|-------|-----|-------------------|
| **Phase 1: Chatbots** (Nov 2022) | Model generates answers from prompts | Human — they read and act on the output |
| **Phase 2: Reasoning** (Sep 2024) | Model reasons before answering, reduces errors | Human — still driving step by step |
| **Phase 3: Agents** (2025-2026) | Agent executes autonomously, verifies its own work | **Nobody** — the human is abstracted away |

When an agent deletes a production database, sends the wrong email, or misconfigures infrastructure — who's accountable? How do you prove what happened? How do you undo it?

And when **fleets** of agents work simultaneously — who authorized what, who spawned whom, and which agent broke which thing?

**MAP is the OS-level liability shield for autonomous agents.**

---

## What It Does

### 1. Cryptographic Provenance Ledger

Every agent action is logged to an append-only, SHA-256 hash-chained ledger:
- Full state snapshots before and after every action
- Tamper-evident — change one entry, all subsequent hashes break
- Exportable as JSON for audit compliance
- Chain verification in one call
- Once a tool has run there is an entry for it, whatever it returned and whatever the critic did. An output or a verdict holding a value the ledger does not record as it is (`NaN`, `Infinity`, a BigInt, a cycle, nesting deeper than 64 levels) is written in reduced form and FLAGGED, and the run stops unless `pauseOnFlag` is `false`. So is a call after which the connected state can no longer be read, or holds a BigInt, a cycle or nesting that deep. The exception is a store that fails: one that refuses the write (`execute()` throws, and the action is not in the ledger) or never answers it (`execute()` does not settle, so give the store's client a timeout)
- A call MAP could not record does not run. If the connected state cannot be read or recorded before a call, `execute()` throws and the tool is not called. A call that names a tool nobody registered throws the same way. Neither leaves an entry. Input the ledger cannot hold is refused, with a FLAGGED entry
- The ledger holds JSON copies, taken when it is given a value. What is hashed is what a store holds (a `Date` is its ISO string, a `Map` an empty object, and in the connected state a number that is not finite is `null`, with no flag), and nothing done to the original afterwards changes an entry. The critic and the reversers are handed JSON copies too, so a critic rule gets a `Date` as a string: parse it before comparing, because a string compared with a `Date` is `false` both ways and the rule would pass. The exception is an output JSON cannot hold, the reduced and FLAGGED case above: the critic is handed the tool's own object, and the reduced form is made when the entry is written
- Calls on one MAP must not overlap, with each other or with a rollback. Each call is recorded when its critic answers, which need not be the order the tools ran in, and a rollback reverses in the order of the record

### 2. Self-Healing Critic Loop

After every tool call that returns, the critic you pass in reviews the result:
- **PASS** — Action is correct, continue
- **CORRECTED** — Error detected. The critic's correction goes through the same gate as any tool call, and both are logged. The correction is not sent back to the critic: MAP records it as PASS, "Auto-correction applied". With `autoCorrect: false` the correction is recorded and not applied, and the run stops for a person
- **FLAGGED** — Dangerous action, execution halts for human review

In the TypeScript executor every critic fails closed, a hand-written one included: one that throws, returns something that is not a verdict, or says CORRECTED without a correction is recorded as FLAGGED. So is a result that is not the protocol's `CriticResult` to the letter: a `correction` with anything but `tool` and `input`, a `cost` with a member the spec does not name, a token count or a latency that is not a whole number of 0 or more (round a `performance.now()` difference). And so is a correction that names `ROLLBACK`, the ledger's own name. The critic is not asked about a call that was refused, a tool that threw, a held ESCALATE call, or a call after which the state could not be recorded: MAP flags those itself.

The critic is a function you supply: `createRuleCritic` for deterministic rules, `createLLMCritic` for a model, `createTieredCritic` to route each action to one of three critics by risk. MAP itself calls no model.

### 3. Reversal Schema (COMPENSATE / RESTORE / ESCALATE)

Every MAP-compliant tool declares how its actions can be reversed:

| Strategy | When | How Rollback Works | Limitations |
|----------|------|-------------------|-------------|
| **COMPENSATE** | Systems that don't allow hard deletes (ERPs, accounting) | Runs the tool's compensating action, `tool.compensate(input, output)` (e.g., credit memo for duplicate invoice) | Matches how regulated industries already work (banks post reversing entries, ERPs issue credit memos). The strongest strategy. |
| **RESTORE** | CRUD APIs with GET + PUT | Captures state before write via `tool.capture()`, pushes original state back on rollback via `tool.restore()` | **Concurrent modification risk:** if another process modifies the same record between action and rollback, restore blindly overwrites their changes (last-write-wins). Best for single-writer environments. |
| **ESCALATE** | Irreversible actions (wire transfers, emails, deploys) | Intercepts before execution — the tool never runs without human approval | Not a rollback strategy. This is a prevention gate. The correct answer for actions that genuinely cannot be undone. |

**How a rollback runs:**

- One rollback of a ledger runs at a time. A second call while the first is still running throws.
- The entries of a rollback are fixed when it starts: the target and every later entry still active. Reversers run newest entry first, oldest last.
- A rollback that cannot finish does not start. Every affected entry is checked first, and one recorded as RESTORE or COMPENSATE with nothing to reverse it makes the rollback throw before any reverser runs.
- Once every reverser has run, the connected state is set back to the snapshot from before the target (your `setState`), and then the ledger is written: a ROLLBACK entry, and each entry of the rollback marked ROLLED_BACK, whether it had a reverser or not. `rollback:complete` is emitted last.
- If a reverser fails, the rollback stops and throws `RollbackError`. The ledger is left exactly as it was: nothing is marked rolled back and no rollback entry is written. A rollback that failed this way leaves no trace in the ledger.
- Reversers that ran have changed the outside world, and MAP can't take that back. `error.reversed` lists every entry whose reversal is done: in this attempt, or in an earlier one you passed as `skip`. The ledger still shows those entries active, so a plain retry reverses them again; pass the list to skip them:

  ```typescript
  import { RollbackError } from '@model-action-protocol/core';

  try {
    await map.rollbackTo(entry.id);
  } catch (error) {
    if (!(error instanceof RollbackError)) throw error;
    // Fix what failed, then finish without refunding anything twice.
    // If this attempt fails too, its error.reversed includes the first one's.
    await map.rollbackTo(entry.id, { skip: error.reversed });
  }
  ```

- MAP cannot tell whether a reverser that threw took effect first (a refund issued, then a timeout reading the reply). That entry, `error.entryId`, is not in `error.reversed`. Check, and add its id to `skip` if it did. Write reversers that are safe to run twice (an idempotency key, or a check before acting) and the question goes away.
- If every reverser ran and the connected state then could not be set back (`error.phase === "state"`: your `setState` threw), or the ledger could not be written (`error.phase === "record"`: the store was down), rolling back again with `skip: error.reversed` finishes the rollback and runs no reverser twice. The state is set back again on the retry, to the same snapshot. A store that fails part-way through the write is the one failure that leaves a trace: that attempt's ROLLBACK entry can already be in the ledger, with some entries marked. The target is still active, and the retry writes its own ROLLBACK entry and marks the rest, the first attempt's entry among them.
- An entry already marked rolled back is never reversed again.
- An action that runs on the same MAP while a rollback is in flight is not part of that rollback: it stays active and is not reversed. The connected state is still set to the snapshot from before the target, so don't run actions on a MAP while it is rolling back.
- Rollback trusts the ledger it is given: your reversers receive copies of the stored `capturedState`, `input` and `output`, as they are. On a ledger loaded from storage, call `map.verifyIntegrity()` before rolling back.
- A tool that declares a reversal only runs if MAP has what it needs to carry it out. `addTool` refuses a tool that declares RESTORE without `capture()` and `restore()`, COMPENSATE without `compensate()`, or a strategy that is none of the three, and one that has a `compensate()` or a `restore()` and declares nothing. A RESTORE tool whose `capture()` throws, returns `undefined`, or returns anything but plain JSON does not run. That is a value the ledger does not record (a number that is not finite, a BigInt, a cycle, nesting deeper than 64 levels), and one JSON would change (a `Date`, a `Map`, a `Set`, a class instance): what `capture()` returns is copied as JSON before the tool runs, `restore()` is given that copy, and it would be handed something `capture()` never returned. Return `null` when there was no prior state, and convert the rest yourself (`date.toISOString()`, `Object.fromEntries(map)`).
- Input is checked against the tool's schema before `capture()` or `execute()` sees it, and before an ESCALATE call is held for approval. An input with a member named `__proto__`, at any depth, is refused before the schema reads it: a schema that keeps unknown keys would make it the prototype of what the tool receives.
- The ledger records the input as the schema read it (for a plain `z.object`: defaults filled in, unknown keys dropped), as a JSON copy taken just before `execute()` runs, so what a `capture()` did to the input is in it. On rollback `compensate(input, output)` is given that record, and nothing is read through the schema again. When the schema's reading is plain JSON, `execute` and `compensate` see the same input. When JSON would change it (the schema made a `Date`, a `Set` or a BigInt of something), the record keeps the input as it was sent, and that is what `compensate` gets.
- A tool that throws is recorded as FLAGGED. A RESTORE tool may have written before it threw, so its entry keeps the state captured before the call and a rollback puts it back. A COMPENSATE tool that threw has no output to compensate with: its entry declares nothing to reverse, and someone has to look.

> **Python v0.1 is narrower.** `rollback_to` has the same order and the same all-or-nothing rule, but only `@reversible` and `@restore` tools have a reverser. An entry from a `@compensate` or `@escalate` tool makes `rollback_to` raise `ReversalFailed` and change nothing in the ledger. It finds that out when it reaches the entry, after reversing the newer ones, and it has no `skip`: a retry runs every reverser again, so write Python reversers to be idempotent. `@restore` does not call `capture` for you, and `@escalate` does not stop the function from running: Python v0.1 records actions, it does not execute them. Details in [`python/README.md`](python/README.md).

**What rollback can't do:**

- **Side effects that left the system.** An email was sent and read. A Slack message was delivered. No rollback fixes that — ESCALATE is the right strategy for these actions.
- **Distributed state across multiple services.** If an agent updated Stripe AND Salesforce AND sent a notification, rolling back one without the others leaves inconsistent state. Coordinated multi-service rollback is a v0.2 problem.
- **Time-sensitive operations.** A stock was sold at $100. By the time rollback runs, the price is $87. COMPENSATE can issue a reversing trade, but the economic outcome is different.

MAP makes rollback **possible and structured** for the majority of agent actions that are API CRUD operations. For the rest, ESCALATE gates them before execution.

### 4. State Rollback

Revert to any prior point in the ledger:
- The rollback itself is logged to the provenance chain
- Rollback doesn't delete history — it preserves the full chain and adds a revert entry
- Rollback reaches the external system, not just the in-memory snapshot: `tool.restore()` for RESTORE tools, `tool.compensate()` for COMPENSATE tools
- A reversal that fails throws and leaves the ledger untouched

### 5. Multi-Agent Provenance (KYA — Know Your Agent)

> **v0.1 status: data shapes, not enforcement.** The types below are in the spec and are carried through serialization. Nothing in v0.1 issues, signs or checks them. `credentialHash` and a grant's `hash` are fields you fill in. The runtimes do not set `agentId`, `parentEntryId` or `lineage` on entries; your code does. And all of these sit outside the entry hash, so they can be changed without breaking the chain. Signed entries, enforced identity and handoffs between agents' ledgers are the v0.2 work in the [roadmap](ROADMAP.md), and are in the [v0.2 working draft](#v02-draft-a-workstream-of-several-agents).

The shapes for a fleet of agents working at once:

**Agent Identity** — who an agent is and who owns it:
```typescript
{
  agentId: string;
  ownerId: string;           // org/user that owns this agent
  ownerDomain: string;       // e.g., "customer.com"
  capabilities: string[];    // what this agent can do
  credentialHash: string;    // SHA-256 of auth credential
}
```

**Authorization Grants** — cross-boundary trust:
```typescript
{
  grantor: AgentIdentity;    // Agent A (requesting)
  grantee: AgentIdentity;    // Agent B (executing)
  scope: string[];           // specific actions authorized
  constraints: {};           // e.g., max amount, time window
  expiresAt?: string;        // when this grant expires
  parentGrantId?: string;    // delegation chain
  hash: string;              // set by the issuer; not checked in v0.1
}
```

**Ephemeral Agent Lifecycle** — spawn tree tracking:
```typescript
{
  agentId: string;
  parentAgentId?: string;    // who spawned this agent
  spawnedAt: string;
  terminatedAt?: string;     // null if still alive
  purpose: string;           // why this agent exists
  isEphemeral: boolean;      // auto-terminate when done
  childAgentIds: string[];   // sub-agents spawned
}
```

A ledger entry can carry `agentId`, `parentEntryId`, and `lineage[]` — the chain from root agent to the action.

### 6. Human-on-the-Loop Approval

> **v0.1 status: a field and a gate, not a workflow.** In TypeScript, an ESCALATE tool stops before it runs and logs a FLAGGED entry that says it is waiting for approval; that holds whether the agent or the critic asked for the tool. (Python v0.1 records actions and does not gate them.) Entries have an `approval` field with the three states below. Neither implementation has a call that approves or rejects yet, and `approval` sits outside the entry hash. In the [v0.2 working draft](#v02-draft-a-workstream-of-several-agents), an approval is an entry signed by a key the person holds (`SignedLedger.approve` in TypeScript). The v0.1 executor does not use it.

The three states:
- `pending` → action awaits review
- `approved` → human confirmed
- `rejected` → human rejected, rollback required

Approval is a separate concern from entry status — clean separation.

---

## MCP + MAP: The Complete Picture

| | MCP | MAP |
|---|---|---|
| **Direction** | Input — what the agent can see | Output — what the agent did |
| **Purpose** | Capability | Accountability |
| **Analogy** | Git (version control) | GitHub (collaboration + audit) |

MCP defines how agents read the world. MAP defines how agents safely write to it. Together they complete the picture for enterprise-grade autonomous agents.

---

## Installation

### TypeScript

```bash
npm install @model-action-protocol/core
```

**Requirements:** Node.js 20+, TypeScript 5.7+. Version in this repository: **0.3.0** (rollback now runs compensating actions and throws when a reversal fails; see [CHANGELOG](CHANGELOG.md)). The npm badge above shows what is published.

### Python

```bash
pip install model-action-protocol
# or with extras:
pip install "model-action-protocol[anthropic,postgres,fastapi]"   # SQLite needs no extra
```

**Requirements:** Python 3.10+. Version in this repository: **0.1.3**; the PyPI badge above shows what is published. See [`python/README.md`](python/README.md) and [`python/DESIGN.md`](python/DESIGN.md). Walkthrough: [`python/examples/quickstart.ipynb`](python/examples/quickstart.ipynb). HTTP demo: [`python/examples/fastapi_app/`](python/examples/fastapi_app/).

### Specification

The wire format is defined in [`spec/SPEC.md`](spec/SPEC.md). Both implementations conform. Conformance fixtures live at [`spec/fixtures/v0.1/`](spec/fixtures/v0.1/) — immutable, version-bumped only via a new spec release. Canonicalization vectors live at [`spec/vectors/v0.1/`](spec/vectors/v0.1/).

---

## Persistence (Optional)

By default, the ledger lives in memory. For production, MAP ships two pluggable storage adapters. Both are **optional peer dependencies** — install whichever you need.

### PostgreSQL

```bash
npm install pg
```

```typescript
import { MAP } from '@model-action-protocol/core';
import { PostgresLedgerStore } from '@model-action-protocol/core/postgres';

const store = new PostgresLedgerStore({
  connectionString: process.env.DATABASE_URL,
  tableName: 'ledger_entries', // optional, default: 'ledger_entries'
  sessionId: 'default',        // optional, for multi-tenant isolation
});

const map = await MAP.load({ ...config, store }, critic);
```

Connection pooling, JSONB entries, concurrent-write retry logic. Contributed by [@mel-cell](https://github.com/mel-cell).

### SQLite

```bash
npm install better-sqlite3
```

```typescript
import { MAP } from '@model-action-protocol/core';
import { SQLiteLedgerStore } from '@model-action-protocol/core/sqlite';

const store = new SQLiteLedgerStore('./ledger.db');

const map = await MAP.load({ ...config, store }, critic);
```

WAL mode, prepared-statement caching, atomic transactions. Good for single-node deployments.

> Use `MAP.load()` instead of `new MAP()` when using a persistent store — it reads any existing entries on startup. `new MAP()` skips that step.

---

## Quick Start

```typescript
import { MAP, createRuleCritic } from '@model-action-protocol/core';
import { z } from 'zod';

// Your state
const database: Record<string, any> = {
  acme:   { id: "acme", name: "Acme Corp", price: 500 },
  globex: { id: "globex", name: "Globex Inc", price: 500 },
};

// 1. Create a critic
const critic = createRuleCritic([
  {
    name: 'no-zero-prices',
    check: ({ stateAfter }) => {
      const state = stateAfter as Record<string, any>;
      const bad = Object.values(state).find((c) => c.price === 0);
      if (bad) {
        return {
          verdict: 'CORRECTED',
          reason: `${bad.name} price was set to $0`,
          correction: { tool: 'updatePrice', input: { customerId: bad.id, price: 299 } },
        };
      }
      return null;
    },
  },
]);

// 2. Initialize MAP
const map = new MAP(
  // Labels for your own records: MAP calls neither model. The critic that
  // runs is the function you pass in.
  { executor: 'claude-opus-5-5', critic: 'claude-haiku-5-5' },
  critic
);

// 3. Register tools
map.registerTool(
  'updatePrice', 'Update a customer price',
  z.object({ customerId: z.string(), price: z.number() }),
  async ({ customerId, price }) => {
    database[customerId].price = price;
    return { updated: customerId, newPrice: price };
  }
);

// 4. Connect state
map.connectState(
  () => JSON.parse(JSON.stringify(database)),
  (state) => Object.assign(database, state),
);

// 5. Execute with full provenance
await map.execute('Migrate pricing', 'updatePrice', { customerId: 'acme', price: 299 });

// 6. Rollback if needed
const ledger = map.getLedger();
await map.rollbackTo(ledger[0].id);

// 7. Export for audit
const audit = map.exportLedger();
// → { protocol: 'map', version: '0.1.0', entries: [...], stats: {...} }

// 8. Verify chain integrity
map.verifyIntegrity(); // → { valid: true }
```

### Python — same scenario

```python
from map import Action, CriticResult, Map, rule_critic, verify_chain

# Your state — a tiny "orders database" stand-in for a real backend.
ORDERS: dict[str, dict] = {}

def place_order(item_id: str, quantity: int) -> dict:
    order_id = f"O-{item_id}-{quantity}-{len(ORDERS)}"
    record = {"orderId": order_id, "item_id": item_id, "quantity": quantity, "status": "open"}
    ORDERS[order_id] = record
    return record

def cancel_order(action: Action, output) -> dict:
    ORDERS[output["orderId"]]["status"] = "cancelled"
    return {"orderId": output["orderId"], "cancelled": True}

# 1. Critic — flag any order over 100 units
def disallow_huge(action, sb, sa):
    if action.input.get("quantity", 0) > 100:
        return CriticResult(verdict="FLAGGED", reason="quantity over 100 needs approval")
    return None

# 2. Wire up MAP with critic + reverser
m = Map()
m.set_critic(rule_critic([disallow_huge]))
decorated = m.reversible(reverser=cancel_order)(place_order)

# 3. Execute — every call is a verifiable ledger entry
output = decorated(item_id="SKU-A", quantity=2)
entry = m.execute(Action(tool="place_order", input={"item_id": "SKU-A", "quantity": 2}, output=output))
# → entry.critic.verdict == "PASS"

# 4. Roll back — reverser fires, world state flips
m.rollback_to(entry.id)
assert ORDERS["O-SKU-A-2-0"]["status"] == "cancelled"

# 5. Audit export + chain verification
chain = [e.model_dump(by_alias=True, exclude_none=True) for e in m.get_entries()]
assert verify_chain(chain) == {"valid": True}
```

For a full narrated walkthrough — including LearningEngine, persistent stores, and the Anthropic SDK integration — see [`python/examples/quickstart.ipynb`](python/examples/quickstart.ipynb). For an HTTP service template, see [`python/examples/fastapi_app/`](python/examples/fastapi_app/).

---

## Cross-language conformance

MAP's claim isn't "we have a TypeScript library and a Python library." It's that **the wire format is the spec, both implementations conform, and ledgers are byte-identical across them**. The proof is in [`spec/SPEC.md` §6.4](spec/SPEC.md) — a worked example with a hand-computed SHA-256 that an automated test on each side asserts equality against.

```typescript
// TypeScript — src/snapshot.ts
import { computeEntryHash, sha256, serializeState } from "@model-action-protocol/core";

const stateHash = sha256(serializeState(null));
const entryHash = computeEntryHash(
  0,
  { tool: "ping", input: {}, output: "pong" },
  stateHash, stateHash,
  "0".repeat(64),
  { verdict: "PASS", reason: "ok" }
);
// → "25d29bc25a183ebdb29b70b6a03ed2ad8d31033d1fb6347f656b21d7e9efb650"
```

```python
# Python — same inputs, same output, byte-identical
from map import GENESIS_HASH, compute_entry_hash, state_hash

null_hash = state_hash(None)
entry_hash = compute_entry_hash(
    sequence=0,
    action={"tool": "ping", "input": {}, "output": "pong"},
    state_before=null_hash, state_after=null_hash,
    parent_hash=GENESIS_HASH,
    critic={"verdict": "PASS", "reason": "ok"},
)
# → "25d29bc25a183ebdb29b70b6a03ed2ad8d31033d1fb6347f656b21d7e9efb650"
```

Six frozen v0.1 fixtures (in [`spec/fixtures/v0.1/`](spec/fixtures/v0.1/)) cover non-ASCII text, nested state, empty payloads and a large payload. Both implementations verify all six.

The fixtures do not reach everything. Every float in them sits between 0.5 and 99.5, their keys are ASCII, and they hold no decomposed (NFD) string and no integer-valued float (RFC 8785 §3.2.2.3 — JS's `JSON.stringify(1.0)` is `"1"`, Python's default `json.dumps(1.0)` is `"1.0"`; we bridge it). Two more layers cover the rest:

- **[`spec/vectors/v0.1/canonicalization.json`](spec/vectors/v0.1/canonicalization.json)** — RFC 8785's own number and key-sorting samples, NFC against NFD, integer-valued floats, and the ranges where Python's `repr()` and ECMAScript lay the same digits out differently (from 1e-9 up to 1e-4 in magnitude, and from 2^53 up to 1e21). Both test suites read this one file.
- **`npm run test:differential`** — in CI on every pull request that targets `main`, each implementation writes random ledgers with its own `Ledger` class and the other verifies them. The seed is printed, and a failure names the command that replays it.

**Numbers are JSON numbers.** MAP's wire format holds IEEE 754 doubles, as RFC 8785 §3.1 requires. An integer too large for a double to hold exactly — a 64-bit id, say — loses digits in JavaScript and is refused in Python. Carry such values as strings.

---

## v0.2 draft: a workstream of several agents

> **A working draft. Nothing in it is frozen,** and a v0.2 ledger written today may not verify under the final text. v0.1 is unaffected. The draft is [`spec/SPEC-v0.2-draft.md`](spec/SPEC-v0.2-draft.md).

When work passes from one agent to another, say from an HR agent to a finance agent to payroll, v0.1 has nothing to say about the crossing. The v0.2 draft makes each agent's ledger a record that someone who does not trust its holder can check:

- **Every entry is signed** by the key of whoever wrote it, and the whole entry is hashed: who acted, when, under which task, and on whose approval.
- **A handoff is committed in both ledgers,** each citing the other, so a forged handoff or a denied one shows.
- **A person's decision is an entry** signed by a key that person holds: an approval before the fact, a review after it.
- **Three answers, not two:** verified, broken, or inconclusive, with what could not be checked listed.

```bash
npx @model-action-protocol/cli verify hr.json finance.json payroll.json --keys keys.json
```

[`spec/fixtures/v0.2/`](spec/fixtures/v0.2/) holds that HR → finance → payroll workstream and five altered copies: a forged handoff, a denied handoff, a backdated review, the key set left out, and HR's ledger left out. The CLI and the verifier app's `/workstream` page give each its expected answer. TypeScript writes and verifies v0.2 ledgers (`@model-action-protocol/core/v2`); Python verifies them (`map.v2`, with the `v2` extra) and does not write them yet. In CI, on every pull request to `main`, the two verifiers check 2,000 random and damaged workstreams, from a new seed each run, and must agree on every finding. Every named kind of damage is applied in turn, so a rare one is not left to chance.

A signature proves who signed, not that a record is complete or true. What v0.2 proves, and what it does not, is [§14 of the draft](spec/SPEC-v0.2-draft.md#14-what-v02-proves-and-what-it-does-not): read it before relying on any of this.

---

## The Paved Path: Pre-Built Tool Packages

Instead of writing reversal schemas from scratch, use pre-built MAP-compliant tools. **An example ships in this repo at [`examples/tools-stripe`](examples/tools-stripe)** — copy it into your project:

```typescript
// Example pattern — see examples/tools-stripe in this repo for the full implementation
import { stripeTools } from './tools-stripe';
stripeTools.forEach(tool => map.addTool(tool));
```

Build tools with typed reversal strategies:

```typescript
import { defineRestoreTool, defineCompensateTool, defineEscalateTool } from '@model-action-protocol/core';

// RESTORE: auto-capture state before write, restore on rollback
const updateCustomer = defineRestoreTool({
  name: 'updateCustomer', description: 'Update customer record',
  inputSchema: z.object({ id: z.string(), email: z.string() }),
  execute: async (input) => api.updateCustomer(input),
  capture: async (input) => api.getCustomer(input.id),
  restore: async (captured) => api.updateCustomer(captured),
});

// COMPENSATE: map forward action to compensating action
const chargeCard = defineCompensateTool({
  name: 'chargeCard', description: 'Charge a credit card',
  inputSchema: z.object({ amount: z.number() }),
  execute: async (input) => stripe.charges.create(input),
  compensate: async (input, output) => stripe.refunds.create({ charge: output.id }),
});

// ESCALATE: require human approval for irreversible actions
const wireTransfer = defineEscalateTool({
  name: 'wireTransfer', description: 'Send a wire transfer',
  inputSchema: z.object({ amount: z.number(), to: z.string() }),
  execute: async (input) => bank.sendWire(input),
  approver: 'treasury@company.com',
});
```

The Stripe example is the only tool integration in this repo. No tool packages are published and none are on the [roadmap](ROADMAP.md); the three builders above are the whole pattern.

---

## Using an LLM Critic (Production)

```typescript
import { MAP, createLLMCritic } from '@model-action-protocol/core';
import { generateText } from 'ai';

const critic = createLLMCritic({
  // Whatever your generateText takes as `model`: an AI Gateway model id,
  // or a provider model object such as anthropic('claude-haiku-5-5').
  model: 'anthropic/claude-haiku-5.5',
  generateText,
});

const map = new MAP(
  { executor: 'claude-opus-5-5', critic: 'claude-haiku-5-5' },
  critic
);
```

The critic asks the model for one JSON object and reads three things from it: `verdict`, `reason` and `correction`. It fails closed: a reply that is anything else (prose around the object, an unknown verdict, CORRECTED with no correction, a correction with more than a tool and an input, a number the ledger cannot hash such as `1e999` or a 64-bit id, nesting deeper than 64 levels, a correction with a `__proto__` member) or a call that throws is FLAGGED, so a broken critic halts the agent and never approves. The TypeScript and Python critics read a reply by the same rules, and both test suites run the replies in [`spec/vectors/v0.1/critic-replies.json`](spec/vectors/README.md).

The action's data is escaped before it goes into the prompt, so a tool's output cannot close the block it is quoted in. That narrows prompt injection and does not end it: the critic is a model reading text someone else may have written. Gate what cannot be undone with ESCALATE, not with a critic's PASS.

Python: `llm_critic(anthropic.Anthropic(), model="claude-haiku-5-5")` does the same against the Anthropic SDK.

---

## Learning Engine — The Ledger IS the Training Data

Every CORRECTED verdict, every FLAGGED action, every human Approve/Reject decision is permanently logged with full context. Over time, this becomes a dataset of "mistakes this organization's agents make" and "how humans want them corrected."

### Level 1: Rule Extraction

After N identical corrections, the system proposes a new deterministic rule. No LLM needed for that check anymore — it becomes a microsecond gate.

```typescript
import { LearningEngine } from '@model-action-protocol/core';

const engine = new LearningEngine();

// Analyze the ledger for repeated correction patterns
const patterns = engine.analyzePatterns(map.getLedger());
// → [{ tool: "reclassifyTransaction", count: 5, summary: "CORRECTED: SOX violation..." }]

// Propose rules from patterns observed 3+ times
const proposals = engine.proposeRules(map.getLedger(), 3);
// → [{ id: "rule_corrected:reclassify...", description: "Auto-proposed: ...", approved: false }]

// Human reviews and approves the rule
proposals.forEach(r => engine.addProposedRule(r));
engine.approveRule(proposals[0].id);

// Use learned rules as the fast tier in the tiered critic
const learnedCritic = engine.toRuleCritic();

// Plug into tiered critic — learned rules run first (microseconds),
// LLM only fires for patterns the rules haven't seen yet
import { createTieredCritic } from '@model-action-protocol/core';

const tieredCritic = createTieredCritic({
  low: learnedCritic,                                                  // μs — learned rules
  medium: createLLMCritic({ model: 'anthropic/claude-haiku-5.5', generateText }),  // fast
  high: createLLMCritic({ model: 'anthropic/claude-sonnet-5.5', generateText }),   // slower, more careful
});
```

The system gets cheaper and faster over time. Every correction that becomes a rule is one fewer LLM call.

### Level 2: Critic Fine-Tuning

Export the corpus of corrections with human decisions as structured training data:

```typescript
const trainingData = engine.exportFineTuningData(map.getLedger());
// → [{
//   input: { action, stateBefore, stateAfter },
//   output: { verdict: "CORRECTED", reason: "SOX violation...", correction: {...} },
//   humanApproval: "approved"
// }]
```

Fine-tune the Critic model on your organization's specific error patterns. The Critic doesn't just know general compliance — it knows YOUR compliance.

### Level 3: Agent Self-Improvement

Give agents their own correction history so they stop repeating mistakes:

```typescript
const memory = engine.exportAgentMemory(map.getLedger(), 'agent-compliance-checker');
// → [{
//   tool: "closeAccount",
//   whatHappened: "Called closeAccount with { accountId: '1200-004' }",
//   verdict: "FLAGGED",
//   lesson: "This action was FLAGGED and required human review: regulatory hold violation.
//            Do not attempt this without explicit approval."
// }]

// Inject into agent's system prompt as learned context
const agentPrompt = `
  You are a compliance agent. Here are lessons from your past actions:
  ${memory.map(m => `- ${m.lesson}`).join('\n')}
`;
```

**Key design principle:** The learning engine reads from the ledger, never modifies it. Proposed rules require human approval before activating. The human stays on the loop even for the learning system.

### Data Privacy

**All learning is local to your organization.** A trust protocol cannot undermine trust.

| Level | Where Data Lives | Shared Across Orgs? | Used for Base Model Training? |
|-------|-----------------|--------------------|-----------------------------|
| **Rule extraction** | Your environment | No | No |
| **Critic fine-tuning** | Your private fine-tuned model | No | No |
| **Agent memory** | Your agent's prompt context | No | No |

- Level 2 fine-tuning is **explicitly opt-in** — you export the data and fine-tune on your terms
- Fine-tuned models are **scoped to your organization** — never cross-pollinated
- MAP does not transmit, aggregate, or share learning data between organizations

---

## Real-Time Events

```typescript
map.on((event) => {
  switch (event.type) {
    case 'action:start':       // Before tool execution
    case 'action:complete':    // After execution + logging
    case 'critic:verdict':     // After critic review
    case 'correction:applied': // After auto-correction
    case 'flagged':            // An action needs a person: FLAGGED, or a correction that was not applied
    case 'rollback:start':     // Checks passed; before the first reverser runs
    case 'rollback:complete':  // After the ledger is written
    case 'session:complete':   // Sequence finished
    case 'error':              // A rollback threw RollbackError: event.error. A rollback refused
                               // outright (unknown id, already rolled back, one already running,
                               // a bad skip id) throws a plain Error and emits nothing
  }
});
```

The event type also names `agent:spawned`, `agent:terminated`, `authorization:granted` and `authorization:revoked`. Nothing in v0.1 emits them.

---

## API Reference

### `new MAP(config, critic)`

| Config | Type | Default | Description |
|--------|------|---------|-------------|
| `executor` | `string` | required | Name of the model that drives your agent. A label: MAP does not call it |
| `critic` | `string` | required | Name of the model your critic uses. A label: the critic that runs is the function you pass |
| `maxActions` | `number` | `50` | Max actions before force-stop |
| `autoCorrect` | `boolean` | `true` | Apply the critic's correction on a CORRECTED verdict. When `false`, the correction is recorded and the run halts as it does for a flag |
| `pauseOnFlag` | `boolean` | `true` | Halt execution on FLAGGED, and on a correction that was not applied |
| `store` | `LedgerStore` | in-memory | Persistence adapter (SQLite, PostgreSQL) |
| `tags` | `string[]` | `[]` | Your own cost-attribution tags. MAP does not read them |

State is always serialized with RFC 8785 canonical JSON; that is what makes the hashes portable, so there is no serializer option.

### Methods

| Method | Description |
|--------|-------------|
| `registerTool(name, desc, schema, fn)` | Register a tool with Zod schema. The name `ROLLBACK` is refused: the ledger uses it for its own entries |
| `addTool(tool)` | Register a pre-built MAPTool (throws if it declares RESTORE or COMPENSATE without the functions to carry it out, declares a strategy that is none of the three, or has a `compensate()` or a `restore()` and declares none) |
| `connectState(getState, setState)` | Connect to your environment. MAP records a JSON copy of what `getState` returns before and after every call, so return plain JSON, nested no deeper than 64 levels |
| `execute(goal, tool, input)` | Execute one action with full provenance |
| `run(goal, actions[])` | Execute a sequence |
| `await rollbackTo(entryId, { skip? })` | Reverse an entry and everything after it (async — runs `restore()` / `compensate()` on the tools; throws `RollbackError` and changes nothing in the ledger if a reversal fails; `skip` names entries whose reverser must not run again) |
| `await rollbackToSafe({ skip? })` | Roll back to before the most recent flagged or corrected action. If that was a correction that could not be applied, to before the action it was meant to fix. Fails and retries like `rollbackTo` |
| `getLedger()` | Get all entries |
| `exportLedger()` | Export audit-ready JSON |
| `verifyIntegrity()` | Verify hash chain |
| `getStats()` | Session statistics |
| `on(handler)` | Subscribe to events |

### Ledger Entry Format

```typescript
{
  id: string;                    // UUID
  sequence: number;               // Position in chain
  timestamp: string;              // ISO 8601
  action: {
    tool: string;
    input: Record<string, unknown>;
    output: unknown;
    reversalStrategy?: "COMPENSATE" | "RESTORE" | "ESCALATE";
    capturedState?: unknown;      // RESTORE: what capture() returned before the write
  };
  stateBefore: string;            // SHA-256 hash
  stateAfter: string;             // SHA-256 hash
  snapshots: { before, after };   // Full serialized state
  parentHash: string;             // Previous entry's hash
  hash: string;                   // SHA-256 of this entry
  critic: {
    verdict: "PASS" | "CORRECTED" | "FLAGGED";
    reason: string;
    correction?: { tool, input };
    cost?: { inputTokens, outputTokens, model, latencyMs, costUsd };
  };
  status: "ACTIVE" | "ROLLED_BACK";
  approval?: "pending" | "approved" | "rejected";
  // Multi-agent provenance
  agentId?: string;               // Which agent acted
  parentEntryId?: string;         // Upstream agent's entry
  lineage?: string[];             // Root → current agent chain
  stateVersion?: number;          // Optimistic concurrency
}
```

---

## Architecture

```
Human Supervisor (one person, many agents)
    │
    ▼
┌──────────────────────────────────────────────────┐
│               @model-action-protocol/core                 │
│                                                  │
│  ┌──────────┐  ┌────────┐  ┌────────────────┐   │
│  │ Executor │→ │ Critic │→ │    Ledger      │   │
│  │ Harness  │  │ (fast) │  │ (SHA-256 chain)│   │
│  └──────────┘  └────────┘  └────────────────┘   │
│       │                          │               │
│  ┌──────────┐  ┌────────────────┐│               │
│  │ Rollback │  │ KYA (Know Your ││               │
│  │ Engine   │  │    Agent)      ││               │
│  └──────────┘  └────────────────┘│               │
│                                  │               │
│  ┌──────────────────────────────┐│               │
│  │  Agent Lifecycle Tracking    ││               │
│  │  (spawn trees, ephemeral)    ││               │
│  └──────────────────────────────┘│               │
└──────────────────────────────────────────────────┘
    │              │              │
    ▼              ▼              ▼
  Agent A      Agent B       Agent C
 (Stripe)    (Salesforce)   (NetSuite)
```

---

## Design Principles

| Principle | How MAP Applies It |
|-----------|---------------------|
| **Messages as state** | The ledger IS the execution state |
| **Errors as feedback** | Critic failures feed back, never crash |
| **Schema-driven tools** | Zod schemas validate before execution |
| **Tiered critics** | `createTieredCritic` routes each action to a rule or an LLM critic by risk |
| **Append-only history** | Rollback adds a revert entry, never deletes |
| **Sub-agents as tool calls** | Entries have `agentId`, `parentEntryId` and `lineage` fields for your code to fill in; v0.1 does not set or check them |

---

## The MAP Protocol

MAP (Model Action Protocol) is an open standard for agent action provenance.

**MCP** standardized how agents use tools (inputs).
**MAP** standardizes how agents prove what they did (outputs).

The strategy:
1. Open-source the protocol → every agent framework adopts it
2. Hand it to regulatory agencies → system of record for agent provenance
3. Commoditize the trust layer → build native zero-latency rollback into agent frameworks

---

## Testing

```bash
# TypeScript
npm test
npm run test:fixtures                    # spec/fixtures/v0.1/ and the canonicalization vectors
npm run test:python-output-conformance   # TS verifies Python-written fixtures

# Python
cd python
pip install -e ".[dev]"
pytest                                   # everything except gated suites
pytest -m postgres                       # requires DB_HOST
pytest -m live_api                       # requires ANTHROPIC_API_KEY

# Both at once, from the repo root: each implementation writes random
# ledgers and the other verifies them. PYTHON must be able to `import map`.
npm run build && PYTHON=python/.venv/bin/python npm run test:differential
```

CI runs all three on every pull request that targets `main` and on every push to `main`; the badge at the top is its result. The suites cover: ledger chaining and tamper detection, hash-chain verification, critic integration (PASS/CORRECTED/FLAGGED), auto-correction, RESTORE/COMPENSATE/ESCALATE reversal lifecycle, atomic stop-on-failure rollback semantics, audit export, event emission, sequence execution, tiered critic routing, custom risk classifiers, LearningEngine pattern fingerprints, tool builders / decorators, JCS canonicalization (RFC 8785's own number and key-order samples, unicode NFC vs NFD, integer-valued floats, nested state, empty/large payloads), cross-language conformance both directions, the LLM critics against the AI SDK's own mock model and an Anthropic-shaped client, and SDK integration with mocked + live Anthropic clients.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on how to contribute to this project.

---

## License

MIT — by [deadpxl](https://deadpxl.studio)
