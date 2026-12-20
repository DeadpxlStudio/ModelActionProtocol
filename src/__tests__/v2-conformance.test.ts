// =============================================================================
// MAP v0.2 — fixture conformance (spec/fixtures/v0.2)
//
// The fixtures are written by scripts/generate-v2-fixtures.mjs and frozen in
// the repository. cases.json says, for each set of ledgers, what a verifier
// must report. An implementation in any language passes when it reads the
// same files and reports the same things.
// =============================================================================

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyWorkstream } from "../v2/verify.js";
import type { Finding, Verdict } from "../v2/verify.js";
import type { KeySet } from "../v2/record.js";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "spec", "fixtures", "v0.2");
const read = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));

interface Where {
  ledger: string;
  sequence?: number;
  check: string;
}
interface Case {
  name: string;
  what: string;
  ledgers: string[];
  keys: boolean;
  expect: {
    result: Verdict;
    ledgers: Record<string, Verdict>;
    failures: Where[];
    unchecked: Where[];
    notSupplied: string[];
    roots?: Array<{ ledger: string; sequence: number; signer: string; to: string }>;
    handoffs?: Array<{ from: string; to: string; state: string }>;
    unreviewed?: Array<{ ledger: string; sequence: number; tool: string }>;
    untasked?: Array<{ ledger: string; sequence: number; tool: string; signer: string }>;
  };
}

const { cases, keys: keysFile } = read("cases.json") as { cases: Case[]; keys: string };
const keySet = read(keysFile) as KeySet;

const where = ({ ledger, sequence, check }: Finding | Where): string => `${check}@${ledger}#${sequence ?? "-"}`;
const sorted = (findings: Array<Finding | Where>): string[] => findings.map(where).sort();

describe("v0.2 fixtures", () => {
  it("has the cases the specification names", () => {
    expect(cases.map((one) => one.name)).toEqual([
      "workstream",
      "forged-handoff",
      "denied-handoff",
      "backdated-review",
      "without-keys",
      "without-hr",
    ]);
  });

  describe.each(cases)("$name", (one) => {
    it(`is ${one.expect.result}`, async () => {
      const result = await verifyWorkstream(one.ledgers.map(read), one.keys ? keySet : { keys: [] });
      const expected = one.expect;

      expect(result.result).toBe(expected.result);
      expect(Object.fromEntries(result.ledgers.map((ledger) => [ledger.ledger, ledger.result]))).toEqual(expected.ledgers);
      expect(sorted(result.failures)).toEqual(sorted(expected.failures));
      expect(sorted(result.unchecked)).toEqual(sorted(expected.unchecked));
      expect(result.notSupplied).toEqual(expected.notSupplied);
      // §11: one finding for a ledger, a record and a check
      for (const findings of [result.failures, result.unchecked]) {
        expect(new Set(findings.map(where)).size).toBe(findings.length);
      }
      if (expected.roots !== undefined) {
        expect(result.roots.map(({ ledger, sequence, signer, to }) => ({ ledger, sequence, signer, to }))).toEqual(expected.roots);
      }
      if (expected.handoffs !== undefined) {
        expect(result.handoffs.map(({ from, to, state }) => ({ from, to, state }))).toEqual(expected.handoffs);
      }
      if (expected.unreviewed !== undefined) {
        expect(result.unreviewed.map(({ ledger, sequence, tool }) => ({ ledger, sequence, tool }))).toEqual(expected.unreviewed);
      }
      if (expected.untasked !== undefined) {
        expect(result.untasked.map(({ ledger, sequence, tool, signer }) => ({ ledger, sequence, tool, signer }))).toEqual(expected.untasked);
      }
    });
  });

  it("ties every result to the bytes: one changed character breaks the clean workstream", async () => {
    const one = cases[0];
    const ledgers = one.ledgers.map((name) => readFileSync(join(FIXTURES, name), "utf8"));
    // 94000 is the amount of the budget transfer, shown in finance's ledger
    expect(ledgers[1]).toContain('"amount": 94000');
    const changed = [ledgers[0], ledgers[1].replace('"amount": 94000', '"amount": 94001'), ledgers[2]];
    const result = await verifyWorkstream(changed.map((text) => JSON.parse(text)), keySet);
    expect(result.result).toBe("broken");
    expect(result.failures.every((failure) => failure.check === "content" && failure.ledger === "finance")).toBe(true);
  });
});
