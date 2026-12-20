#!/usr/bin/env node
// =============================================================================
// Writes spec/fixtures/v0.2/: one workstream of three ledgers, and copies of
// it that are wrong in ways a verifier has to catch.
//
//   npm run build && node scripts/generate-v2-fixtures.mjs           write
//   npm run build && node scripts/generate-v2-fixtures.mjs --check   compare with what is on disk
//
// Nothing here is random. Keys come from labelled seeds, time from a fixed
// clock, and Ed25519 signatures are deterministic. Two runs write the same
// bytes, and so does any other implementation that takes the same steps.
//
// The keys are public by construction: anyone can derive them from the
// labels below. They sign fixtures and nothing else.
// =============================================================================

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "spec", "fixtures", "v0.2");

let v2;
try {
  v2 = await import(pathToFileURL(join(ROOT, "dist", "v2", "index.js")).href);
} catch (error) {
  console.error(`Could not load dist/v2/index.js (${error.message}). Run \`npm run build\` first.`);
  process.exit(2);
}
const { SignedLedger, createSigner, keySetRow, keyPairFromSeed, MAP_V2_VERSION } = v2;

// ─── who signs ──────────────────────────────────────────────────────────────

const SEED_LABEL = "map-v0.2-fixture-key:";

async function party(id, type) {
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SEED_LABEL + id)));
  const { publicJwk, privateJwk } = await keyPairFromSeed(seed);
  const signer = createSigner({ id, type }, privateJwk);
  return { signer, privateJwk, row: keySetRow(signer, publicJwk) };
}

const dana = await party("dana@example.com", "human"); // HR business partner
const omar = await party("omar@example.com", "human"); // finance controller
const hr = await party("hr-agent", "agent");
const fin = await party("finance-agent", "agent");
const pay = await party("payroll-agent", "agent");

// ─── when ───────────────────────────────────────────────────────────────────

/** A clock that starts on a Monday morning and moves a minute each time it is read. */
function clockFrom(start) {
  let now = Date.parse(start);
  return () => {
    const stamp = new Date(now).toISOString();
    now += 60_000;
    return stamp;
  };
}

/** A clock that reads out the times it is given, then stops. */
function clockOf(times) {
  const left = [...times];
  return () => {
    if (left.length === 0) throw new Error("the clock ran out");
    return left.shift();
  };
}

// ─── the workstream ─────────────────────────────────────────────────────────

const TRANSFER = { amount: 94000, from: "Sales", to: "Support" };
const PAY_TASK = { costCentre: { employee: "E-2291", from: "CC-SALES", to: "CC-SUPPORT" } };
const PAY_CHANGE = {
  tool: "updatePayrollRecord",
  input: { employee: "E-2291", costCentre: "CC-SUPPORT" },
  output: { ok: true },
  before: { costCentre: "CC-SALES" },
  after: { costCentre: "CC-SUPPORT" },
  reversal: { strategy: "RESTORE", captured: { costCentre: "CC-SALES" } },
  critic: { verdict: "PASS", reason: "one record, as asked" },
};

const clock = clockFrom("2027-01-11T09:00:00.000Z");
const hrL = new SignedLedger("hr", clock);
const finL = new SignedLedger("finance", clock);
const payL = new SignedLedger("payroll", clock);

// Dana asks the HR agent to move a role. The agent takes it up and changes the plan.
const root = await hrL.handoff(dana.signer, {
  to: { id: "hr-agent" },
  task: { change: "move 1 FTE", from: "Sales", to: "Support", effective: "2027-02-01" },
  scope: ["updateHeadcountPlan", "reforecastBudget", "postBudgetTransfer", "updatePayrollRecord"],
  approval: ["postBudgetTransfer"],
  goal: "Move one role from Sales to Support from 1 February",
});
await hrL.accept(hr.signer, { record: root });
await hrL.action(hr.signer, {
  tool: "updateHeadcountPlan",
  input: { from: "Sales", to: "Support", fte: 1 },
  output: { planVersion: 42 },
  before: { sales: 12, support: 7 },
  after: { sales: 11, support: 8 },
  reversal: { strategy: "RESTORE", captured: { sales: 12, support: 7 } },
  critic: { verdict: "PASS", reason: "matches the request" },
  task: root,
});

// HR hands the budget side to finance, with less than it was handed.
const toFin = await hrL.handoff(hr.signer, {
  to: { id: "finance-agent" },
  task: { reforecast: { from: "Sales", to: "Support", fte: 1 }, planVersion: 42 },
  scope: ["reforecastBudget", "postBudgetTransfer", "updatePayrollRecord"],
  approval: ["postBudgetTransfer"],
  under: root,
});
await finL.accept(fin.signer, { record: toFin, head: hrL.newest });
await finL.action(fin.signer, {
  tool: "reforecastBudget",
  input: { fte: 1 },
  output: { delta: 94000 },
  before: { sales: 1200000, support: 700000 },
  after: { sales: 1106000, support: 794000 },
  critic: { verdict: "PASS", reason: "totals unchanged" },
  task: toFin,
});

// The transfer needs a person: held, approved by Omar, then run.
const held = await finL.action(fin.signer, {
  tool: "postBudgetTransfer",
  input: TRANSFER,
  outcome: "held",
  before: { posted: false },
  reversal: { strategy: "ESCALATE" },
  task: toFin,
});
const approval = await finL.approve(omar.signer, held, "approved", "within the Q1 envelope");
const transfer = await finL.action(fin.signer, {
  tool: "postBudgetTransfer",
  input: TRANSFER,
  output: { journal: "JE-1181" },
  before: { posted: false },
  after: { posted: true },
  reversal: { strategy: "ESCALATE" },
  approval,
  task: toFin,
});

// Finance hands the pay change to payroll, with less again.
const toPay = await finL.handoff(fin.signer, {
  to: { id: "payroll-agent" },
  task: PAY_TASK,
  scope: ["updatePayrollRecord"],
  under: toFin,
});
const seenByPayroll = finL.newest;
await payL.accept(pay.signer, { record: toPay, head: seenByPayroll });
await payL.action(pay.signer, { ...PAY_CHANGE, task: toPay });
const payDone = await payL.return(pay.signer, toPay, { status: "completed", result: { employee: "E-2291" } });
await payL.close(pay.signer);

// Results travel back up, and two people look at what was done.
await finL.acceptResult(fin.signer, { record: payDone, head: payL.newest }, toPay);
const finDone = await finL.return(fin.signer, toFin, { status: "completed", result: { journal: "JE-1181" } });
await finL.review(omar.signer, { from: 0, to: finL.getRecords().length - 1, verdict: "accepted" });
await finL.close(fin.signer);

await hrL.acceptResult(hr.signer, { record: finDone, head: finL.newest }, toFin);
const hrDone = await hrL.return(hr.signer, root, { status: "completed", result: { planVersion: 42 } });
await hrL.acceptResult(dana.signer, { record: hrDone }, root);
await hrL.review(dana.signer, { from: 0, to: hrL.getRecords().length - 1, verdict: "accepted" });
await hrL.close(hr.signer);

// ─── the broken copies ──────────────────────────────────────────────────────

// 1. A forged handoff. The payroll agent presents a second ledger in which
//    finance hands it the budget transfer too. It cannot sign as finance, so
//    it signs the "handoff" with its own key under finance's name.
const laterClock = clockFrom("2027-01-12T09:00:00.000Z");
const asFinance = createSigner({ id: "finance-agent", type: "agent" }, pay.privateJwk);
const forged = await new SignedLedger("finance", laterClock).handoff(asFinance, {
  to: { id: "payroll-agent" },
  task: { post: "the Q2 transfer as well" },
  scope: ["updatePayrollRecord", "postBudgetTransfer"],
});
const sideL = new SignedLedger("payroll-side", laterClock);
await sideL.accept(pay.signer, { record: forged });
await sideL.action(pay.signer, {
  tool: "postBudgetTransfer",
  input: { amount: 500000, from: "Sales", to: "Support" },
  output: { journal: "JE-1190" },
  before: { posted: false },
  after: { posted: true },
  task: forged,
});

// 2. A denied handoff. HR presents its ledger as it stood before it handed
//    anything to finance. On its own, that ledger verifies.
const hrDenied = hrL.export();
hrDenied.records = hrDenied.records.slice(0, toFin.entry.sequence);

// 3. A backdated review. Payroll's ledger shows nobody reviewed its change.
//    Payroll and a reviewer rebuild it so that a review sits before the
//    result went back, and sign everything again. On its own, the rebuilt
//    ledger verifies, and its first two records are the real ones.
const [realAccept, realChange, realReturn, realClose] = payL.getRecords();
const afterTheChange = new Date(Date.parse(realChange.entry.timestamp) + 30_000).toISOString();
const payRebuilt = new SignedLedger(
  "payroll",
  clockOf([realAccept.entry.timestamp, realChange.entry.timestamp, afterTheChange, realReturn.entry.timestamp, realClose.entry.timestamp])
);
await payRebuilt.accept(pay.signer, { record: toPay, head: seenByPayroll });
await payRebuilt.action(pay.signer, { ...PAY_CHANGE, task: toPay });
await payRebuilt.review(omar.signer, { from: 0, to: 1, verdict: "accepted" });
await payRebuilt.return(pay.signer, toPay, { status: "completed", result: { employee: "E-2291" } });
await payRebuilt.close(pay.signer);
for (const i of [0, 1]) {
  if (payRebuilt.getRecords()[i].hash !== payL.getRecords()[i].hash) {
    throw new Error(`the rebuilt payroll ledger should begin with the real records; record ${i} differs`);
  }
}

// ─── what a verifier must say ───────────────────────────────────────────────

const WORKSTREAM = ["workstream/hr.json", "workstream/finance.json", "workstream/payroll.json"];
const closed = (from, to) => ({ from, to, state: "closed" });
const ALL_CLOSED = [
  closed("dana@example.com", "hr-agent"),
  closed("hr-agent", "finance-agent"),
  closed("finance-agent", "payroll-agent"),
];
const PAYROLL_UNREVIEWED = [{ ledger: "payroll", sequence: 1, tool: "updatePayrollRecord" }];

/** With no key set: every signature, every carried copy, and the approval the transfer ran on. */
const withoutKeys = [];
for (const ledger of [hrL, finL, payL]) {
  for (const record of ledger.getRecords()) {
    withoutKeys.push({ ledger: ledger.id, sequence: record.entry.sequence, check: "signature" });
    if (record.content?.cited !== undefined) {
      withoutKeys.push({ ledger: ledger.id, sequence: record.entry.sequence, check: "content" });
    }
  }
}
withoutKeys.push({ ledger: "finance", sequence: transfer.entry.sequence, check: "approval" });

const cases = [
  {
    name: "workstream",
    what: "A headcount change passes from a person to an HR agent, a finance agent and a payroll agent, with one approval before the fact and two reviews after it.",
    ledgers: WORKSTREAM,
    keys: true,
    expect: {
      result: "verified",
      ledgers: { hr: "verified", finance: "verified", payroll: "verified" },
      failures: [],
      unchecked: [],
      notSupplied: [],
      roots: [{ ledger: "hr", sequence: 0, signer: "dana@example.com", to: "hr-agent" }],
      handoffs: ALL_CLOSED,
      unreviewed: PAYROLL_UNREVIEWED,
      // every action here was done under a task someone handed over
      untasked: [],
    },
  },
  {
    name: "forged-handoff",
    what: "The payroll agent shows a second ledger in which finance hands it the budget transfer. The handoff is signed with payroll's own key under finance's name, and finance's ledger does not hold it.",
    ledgers: [...WORKSTREAM, "forged-handoff/payroll-side.json"],
    keys: true,
    expect: {
      result: "broken",
      ledgers: { hr: "verified", finance: "verified", payroll: "verified", "payroll-side": "broken" },
      failures: [
        { ledger: "payroll-side", sequence: 0, check: "content" },
        { ledger: "payroll-side", sequence: 0, check: "cited-entry" },
        { ledger: "payroll-side", sequence: 1, check: "cited-entry" },
      ],
      unchecked: [{ ledger: "payroll-side", check: "scope" }],
      notSupplied: [],
    },
  },
  {
    name: "denied-handoff",
    what: "HR presents its ledger as it stood before the handoff to finance. That ledger verifies on its own. Finance carries the handoff HR signed, so the break is HR's.",
    ledgers: ["denied-handoff/hr.json", "workstream/finance.json", "workstream/payroll.json"],
    keys: true,
    expect: {
      result: "broken",
      ledgers: { hr: "broken", finance: "verified", payroll: "verified" },
      // HR's ledger ends at record 2; record 3 is where the handoff was
      failures: [{ ledger: "hr", sequence: toFin.entry.sequence, check: "cited-entry" }],
      unchecked: [],
      notSupplied: [],
    },
  },
  {
    name: "backdated-review",
    what: "Payroll's ledger is rebuilt so that a review sits before the result went back, and every record is signed again. That ledger verifies on its own. Finance carries the result and the closing record payroll signed first, and the rebuilt ledger holds neither.",
    ledgers: ["workstream/hr.json", "workstream/finance.json", "backdated-review/payroll.json"],
    keys: true,
    expect: {
      result: "broken",
      ledgers: { hr: "verified", finance: "verified", payroll: "broken" },
      failures: [
        { ledger: "payroll", sequence: realReturn.entry.sequence, check: "cited-entry" },
        { ledger: "payroll", sequence: realClose.entry.sequence, check: "cited-entry" },
      ],
      unchecked: [],
      notSupplied: [],
      // the rebuilt ledger says its change was reviewed, which is the point of rebuilding it
      unreviewed: [],
    },
  },
  {
    name: "without-keys",
    what: "The clean workstream with no key set. Nothing fails and no signature can be checked, so the result is neither verified nor broken.",
    ledgers: WORKSTREAM,
    keys: false,
    expect: {
      result: "inconclusive",
      ledgers: { hr: "inconclusive", finance: "inconclusive", payroll: "inconclusive" },
      failures: [],
      unchecked: withoutKeys,
      notSupplied: [],
      handoffs: ALL_CLOSED,
    },
  },
  {
    name: "without-hr",
    what: "Finance's and payroll's ledgers without HR's. The handoff from HR travels with finance's acceptance, so every rule about it still runs. Whether HR's ledger still holds it was not checked, and the result says so.",
    ledgers: ["workstream/finance.json", "workstream/payroll.json"],
    keys: true,
    expect: {
      result: "inconclusive",
      ledgers: { finance: "verified", payroll: "verified" },
      failures: [],
      unchecked: [{ ledger: "hr", check: "cited-entry" }],
      notSupplied: ["hr"],
      unreviewed: PAYROLL_UNREVIEWED,
    },
  },
];

// ─── write, or compare ──────────────────────────────────────────────────────

const text = (value) => `${JSON.stringify(value, null, 2)}\n`;
const files = new Map([
  ["workstream/hr.json", text(hrL.export())],
  ["workstream/finance.json", text(finL.export())],
  ["workstream/payroll.json", text(payL.export())],
  ["forged-handoff/payroll-side.json", text(sideL.export())],
  ["denied-handoff/hr.json", text(hrDenied)],
  ["backdated-review/payroll.json", text(payRebuilt.export())],
  ["keys.json", text({ keys: [dana.row, omar.row, hr.row, fin.row, pay.row] })],
  ["cases.json", text({ protocol: "map", version: MAP_V2_VERSION, keys: "keys.json", seedLabel: SEED_LABEL, cases })],
]);

if (process.argv.includes("--check")) {
  const stale = [];
  for (const [name, expected] of files) {
    let found;
    try {
      found = readFileSync(join(OUT, name), "utf8");
    } catch {
      found = undefined;
    }
    if (found !== expected) stale.push(name);
  }
  if (stale.length > 0) {
    console.error(`spec/fixtures/v0.2 is not what this script writes: ${stale.join(", ")}`);
    console.error("If the format changed on purpose, run it without --check and commit the result.");
    process.exit(1);
  }
  console.log(`spec/fixtures/v0.2: ${files.size} files match.`);
} else {
  for (const [name, content] of files) {
    mkdirSync(dirname(join(OUT, name)), { recursive: true });
    writeFileSync(join(OUT, name), content);
  }
  console.log(`Wrote ${files.size} files to ${OUT}`);
}
