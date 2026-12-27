# `@model-action-protocol/cli`

CLI for the Model Action Protocol. Verifies ledgers from the command line.

## Install

The CLI is not on npm yet. Build it from a clone of the repository:

```bash
git clone https://github.com/DeadpxlStudio/ModelActionProtocol.git && cd ModelActionProtocol
npm install && npm run build && npm run build:cli
```

## Usage

From the repository root, `node packages/cli/bin/map.js` is the `map` command:

```bash
# Verify a ledger file
node packages/cli/bin/map.js verify ./agent.ledger.json

# Verify from stdin
cat ./agent.ledger.json | node packages/cli/bin/map.js verify -

# Machine-readable output
node packages/cli/bin/map.js verify ./agent.ledger.json --json
```

`verify` checks the hash chain (spec §7): sequence, genesis hash, linkage and every entry hash. It does not compare `snapshots` with the state hashes, so read the snapshots in an export as the writer's copy of the state, not as something the chain vouches for byte by byte.

Exit codes: `0` valid, `1` tampered, `2` argument or parse error.

## Web verifier

For a shareable view of any ledger:

```
https://verify.modelactionprotocol.org
```

## Producing a ledger

A MAP ledger is whatever `map.exportLedger()` from `@model-action-protocol/core` returns. Save the JSON to disk:

```ts
import { writeFileSync } from "node:fs";
const ledger = map.exportLedger();
writeFileSync("./agent.ledger.json", JSON.stringify(ledger, null, 2));
```

## Roadmap

- `map verify` ✅
- Verifying several agents' ledgers together, with the handoffs between them (MAP v0.2; see the repository's `ROADMAP.md`)
