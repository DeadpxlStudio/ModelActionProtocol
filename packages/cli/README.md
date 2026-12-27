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

## Several ledgers: a workstream (v0.2 draft)

MAP v0.2 is a working draft (`spec/SPEC-v0.2-draft.md` in the repository): every entry is signed, and work handed from one agent to another is committed in both agents' ledgers. Hand `verify` every ledger of the workstream and the key set you trust:

```bash
node packages/cli/bin/map.js verify hr.json finance.json payroll.json --keys keys.json
```

Each ledger is checked on its own, then against the others: that both sides committed to each handoff, that scope only narrows, that approvals came first and were spent once, and which actions a person reviewed. The answer is one of three:

- **verified**: every check ran and passed;
- **broken**: a check failed. The output names the ledger and the record where the break shows, which is not always the ledger that caused it (spec §14.8);
- **inconclusive**: nothing failed, and something could not be checked: a signature whose key is not in the key set, or a ledger that is cited and was not supplied. The output lists what.

Without `--keys` no signature is checked, and the answer is at best inconclusive. `--trust-embedded` also trusts the keys each ledger carries, which are its exporter's own claim. v0.2 ledgers are read from files, not from stdin, and a file is read the one way spec §12.1 allows. A file that is not strict JSON in UTF-8 (a byte-order mark, a comment, `NaN`, a trailing comma) or that nests more than 128 levels deep is unreadable, and then there is no result. `--json` gives the full result.

Exit codes for a workstream: `0` verified, `1` broken, `2` a file could not be read or the key set could not be used, `3` inconclusive.

`spec/fixtures/v0.2/` holds a workstream to try it on, and five altered copies with the answer each must give.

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
- Verifying several agents' ledgers together, with the handoffs between them ✅ (MAP v0.2, working draft)
