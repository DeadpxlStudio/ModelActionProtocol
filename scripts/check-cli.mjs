#!/usr/bin/env node
// =============================================================================
// Runs the built CLI the way a person would and checks what it says and how
// it exits: v0.1 ledgers one at a time, and every v0.2 case in
// spec/fixtures/v0.2/cases.json.
//
//   npm run build && npm run build:cli && node scripts/check-cli.mjs
//
// It takes the path of another copy, such as one installed from npm:
//
//   node scripts/check-cli.mjs <folder>/node_modules/@model-action-protocol/cli/bin/map.js
// =============================================================================

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, "packages", "cli", "bin", "map.js");
const V1 = join(ROOT, "spec", "fixtures", "v0.1");
const V2 = join(ROOT, "spec", "fixtures", "v0.2");
const EXIT = { verified: 0, broken: 1, inconclusive: 3 };

let failed = 0;
let ran = 0;

function map(args, input) {
  const done = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input, env: { ...process.env, NO_COLOR: "1" } });
  return { code: done.status, out: done.stdout, err: done.stderr };
}

function check(label, good, detail = "") {
  ran++;
  if (good) {
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? `\n         ${detail}` : ""}`);
  }
}

const where = ({ ledger, sequence, check: name }) => `${name}@${ledger}#${sequence ?? "-"}`;
const sorted = (findings) => findings.map(where).sort().join(" ");

// ─── v0.1: one ledger at a time, as before ──────────────────────────────────

console.log("v0.1");
const fixture = join(V1, "pass-only-3-actions.json");
const tampered = join(ROOT, "apps", "verifier", "public", "sample-tampered.ledger.json");
{
  const run = map(["verify", fixture]);
  check("a fixture verifies: exit 0", run.code === 0 && run.out.includes("Verified"), `exit ${run.code}`);
}
{
  const run = map(["verify", fixture, "--json"]);
  check("--json says valid", run.code === 0 && JSON.parse(run.out).valid === true, run.out.slice(0, 120));
}
{
  const run = map(["verify", "-"], readFileSync(fixture, "utf8"));
  check("a fixture from stdin verifies", run.code === 0 && run.out.includes("Verified"), `exit ${run.code}`);
}
{
  const run = map(["verify", tampered]);
  check("a tampered ledger: exit 1", run.code === 1 && run.out.includes("Tampered"), `exit ${run.code}`);
}
{
  const run = map(["verify", join(ROOT, "no-such-ledger.json")]);
  check("a file that is not there: exit 2", run.code === 2, `exit ${run.code}`);
}

// ─── v0.2: every case, through the CLI ──────────────────────────────────────

console.log("v0.2");
const { cases } = JSON.parse(readFileSync(join(V2, "cases.json"), "utf8"));
for (const one of cases) {
  const args = ["verify", ...one.ledgers.map((name) => join(V2, name)), ...(one.keys ? ["--keys", join(V2, "keys.json")] : []), "--json"];
  const run = map(args);
  let report;
  try {
    report = JSON.parse(run.out);
  } catch {
    check(`${one.name}: prints JSON`, false, run.out.slice(0, 200) + run.err.slice(0, 200));
    continue;
  }
  const expected = one.expect;
  check(`${one.name}: ${expected.result}, exit ${EXIT[expected.result]}`, report.result === expected.result && run.code === EXIT[expected.result], `said ${report.result}, exit ${run.code}`);
  check(
    `${one.name}: the same findings`,
    sorted(report.failures) === sorted(expected.failures) && sorted(report.unchecked) === sorted(expected.unchecked),
    `failures: ${sorted(report.failures)} | unchecked: ${sorted(report.unchecked)}`
  );
  check(
    `${one.name}: each ledger's own result`,
    JSON.stringify(Object.fromEntries(report.ledgers.map((ledger) => [ledger.ledger, ledger.result]))) === JSON.stringify(expected.ledgers),
    JSON.stringify(report.ledgers.map((ledger) => [ledger.ledger, ledger.result]))
  );
}
{
  const clean = cases[0];
  const run = map(["verify", ...clean.ledgers.map((name) => join(V2, name)), "--keys", join(V2, "keys.json")]);
  check("the clean workstream, as a person reads it", run.code === 0 && run.out.includes("Verified") && run.out.includes("handoffs"), run.out.slice(0, 200));
}
{
  // One v0.2 ledger, nothing said about keys: the file decides that it is v0.2.
  const run = map(["verify", join(V2, "workstream", "payroll.json"), "--json"]);
  let result;
  try {
    result = JSON.parse(run.out).result;
  } catch {
    result = undefined;
  }
  check("one v0.2 ledger with no keys is inconclusive: exit 3", run.code === 3 && result === "inconclusive", `said ${result}, exit ${run.code}`);
}

// ─── what it refuses ────────────────────────────────────────────────────────

console.log("usage");
{
  const run = map(["verify", fixture, fixture]);
  check("two v0.1 ledgers: exit 2, and it says why", run.code === 2 && run.err.includes("not a v0.2 ledger export"), `exit ${run.code} ${run.err.slice(0, 160)}`);
}
{
  const run = map(["verify", fixture, "--keys"]);
  check("--keys with no file: exit 2", run.code === 2 && run.err.includes("--keys"), `exit ${run.code}`);
}
{
  const run = map(["verify", fixture, "--no-such-option"]);
  check("an option it does not know: exit 2", run.code === 2 && run.err.includes("--no-such-option"), `exit ${run.code}`);
}
{
  const run = map(["verify", "-", "--keys", join(V2, "keys.json")], readFileSync(join(V2, "workstream", "hr.json"), "utf8"));
  check("a v0.2 ledger on stdin: exit 2", run.code === 2 && run.err.includes("stdin"), `exit ${run.code}`);
}
{
  const run = map(["verify", join(V2, "workstream", "hr.json"), "--keys", join(V2, "no-such-keys.json")]);
  check("a key set that is not there: exit 2", run.code === 2, `exit ${run.code}`);
}

// ─── output larger than a pipe, and a reader that stops early ───────────────

console.log("output");
{
  // No key set, so every record carries a finding and the report is long.
  // Read through a pipe, all of it has to arrive: an exit that does not wait
  // for queued output cuts it off in the middle.
  const clean = cases[0];
  const run = map(["verify", ...clean.ledgers.map((name) => join(V2, name)), "--json"]);
  let whole = false;
  try {
    whole = JSON.parse(run.out).result === "inconclusive" && run.out.endsWith("}\n");
  } catch {
    whole = false;
  }
  check(`a long report arrives whole through a pipe (${Buffer.byteLength(run.out)} bytes)`, whole && run.code === 3, `exit ${run.code}, ends ${JSON.stringify(run.out.slice(-20))}`);
}
{
  // The reader takes the first bytes and closes. The result does not change.
  // The report has to be far larger than a pipe holds, or the whole of it is
  // written before the reader has gone: 1,500 records with no key set make
  // one of several hundred kilobytes.
  const { SignedLedger, createSigner, keyPairFromSeed } = await import(pathToFileURL(join(ROOT, "dist", "v2", "index.js")).href);
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("check-cli")));
  const signer = createSigner({ id: "long-agent", type: "agent" }, (await keyPairFromSeed(seed)).privateJwk);
  const ledger = new SignedLedger("long", () => "2027-01-11T09:00:00.000Z");
  for (let n = 0; n < 1500; n++) {
    await ledger.action(signer, { tool: "step", input: n, before: n, after: n + 1, withhold: true });
  }
  const dir = mkdtempSync(join(tmpdir(), "map-check-cli-"));
  try {
    const file = join(dir, "long.json");
    writeFileSync(file, JSON.stringify(ledger.export()));
    const whole = map(["verify", file, "--json"]);
    const size = Buffer.byteLength(whole.out);
    const child = spawn(process.execPath, [CLI, "verify", file, "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdout.once("data", () => child.stdout.destroy());
    const code = await new Promise((done) => child.on("close", done));
    check(
      `a reader that stops early changes nothing (${size} bytes): same exit code, no stack trace`,
      whole.code === 3 && size > 300_000 && JSON.parse(whole.out).result === "inconclusive" && code === whole.code && err === "",
      `read whole: exit ${whole.code}, ${size} bytes; stopped early: exit ${code} ${err.slice(0, 200)}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(failed === 0 ? `PASS: ${ran} checks` : `FAIL: ${failed} of ${ran} checks`);
process.exit(failed === 0 ? 0 : 1);
