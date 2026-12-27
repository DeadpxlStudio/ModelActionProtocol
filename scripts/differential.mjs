#!/usr/bin/env node
// =============================================================================
// Cross-language differential test.
//
//   npm run build && npm run test:differential
//
// Every run writes fresh, random ledgers with both reference implementations
// (the real Ledger class on each side) and has each implementation verify the
// ledgers the other one just wrote. The frozen fixtures pin six ledgers; this
// covers the ground between them, and it leans on the values that have broken
// cross-language hashing before:
//
//   - numbers below 1e-4, and from 2^53 up to 1e21, where Python's repr() and
//     ECMAScript lay the same digits out differently
//   - object keys whose UTF-16 order differs from their code point order
//   - null where the data model says "any JSON value", next to fields that
//     are simply absent
//
// The seed is random and printed. To replay a failure:
//
//   SEED=<seed> npm run test:differential
//
// Environment: SEED (default: random), LEDGERS (per implementation, default
// 200), PYTHON (default: python3; it must be able to `import map`).
//
// The Python half is python/scripts/differential.py. This file can also run
// one half on its own: `write <dir>` or `verify <dir>`.
// =============================================================================

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON_HALF = join(ROOT, "python", "scripts", "differential.py");

let core;
try {
  core = await import(pathToFileURL(join(ROOT, "dist", "index.js")).href);
} catch (error) {
  console.error(`Could not load dist/index.js (${error.message}). Run \`npm run build\` first.`);
  process.exit(2);
}
const { Ledger, verifyChain, serializeState, sha256 } = core;

// ─── Random values ──────────────────────────────────────────────────────────

/** mulberry32: a small seeded generator, so a run can be replayed. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STRINGS = [
  "", "plain", 'with "quotes" and \\ backslash', "line\nbreak\ttab\r\b\f", "\u0000\u0001\u001f",
  "\u007f\u0080\u00ff", "caf\u00e9", "cafe\u0301", "\u4f60\u597d", "\ud83e\udd50", "\ud835\udcb3",
  "\u2028\u2029", "\ue000", "\uffff", "\ufb01", "\u20ac", "<script>&amp;</script>", "1e3", " padded ",
];

const KEYS = [
  "a", "b", "A", "_", "id", "amount", "1", "2", "10", "01", "1.5", "-1", "", " ", "\u00e9", "e\u0301",
  "\u20ac", "\r", "\n", '"', "\\", "\u0080", "\ud83d\ude02", "\ue000", "\ufb33", "\uffff", "__proto__",
  "constructor", "toString", "length",
];

const TOOLS = ["updatePrice", "issueRefund", "sendWire", "reclassify", "note"];
const MODELS = ["critic-small", "critic-large"];

function makeGenerator(seed) {
  const rand = mulberry32(seed);
  const int = (n) => Math.floor(rand() * n);
  const pick = (items) => items[int(items.length)];
  const numbers = {};

  const view = new DataView(new ArrayBuffer(8));
  /** 1 to 17 random significant digits, at the given power of ten. */
  const decimal = (exponent) => {
    let digits = String(1 + int(9));
    for (let i = int(17); i > 0; i--) digits += int(10);
    return Number(`${digits[0]}.${digits.slice(1) || "0"}e${exponent}`);
  };

  // Each class is a range where a number serializer can go wrong.
  const classes = {
    safeInteger: () =>
      pick([
        0, 1, -1, 255, 2 ** 31, -(2 ** 31), 9007199254740991, -9007199254740991,
        int(2 ** 31), -int(2 ** 31), int(2 ** 21) * 2 ** 32 + int(2 ** 32),
      ]),
    below1e4: () => decimal(-(5 + int(16))) * (int(8) ? 1 : -1), // [1e-20, 1e-4)
    from2to53: () => 2 ** 53 + 2 * int(2 ** 30), // integers no longer "safe"
    from1e16to1e21: () => decimal(16 + int(5)), // ECMAScript writes plain digits
    from1e21: () => decimal(21 + int(280)), // exponent form
    anyDouble: () => {
      for (;;) {
        view.setUint32(0, int(2 ** 32));
        view.setUint32(4, int(2 ** 32));
        const value = view.getFloat64(0);
        if (Number.isFinite(value)) return value;
      }
    },
    shortDecimal: () => Number((rand() * 10 ** int(7)).toFixed(int(6))) * (int(4) ? 1 : -1),
    edge: () =>
      pick([
        1e21, 1e-6, 1e-7, 9007199254740992, 9007199254740994, 1e20, 123456789012345680000, 5e-324,
        1.7976931348623157e308, 2.2250738585072014e-308, -0, 4.35, 0.1 + 0.2, 100.5, 1e-4, 9.999e-5,
      ]),
  };
  const classNames = Object.keys(classes);

  function number() {
    const name = pick(classNames);
    numbers[name] = (numbers[name] ?? 0) + 1;
    return classes[name]();
  }

  function codePoint() {
    switch (int(6)) {
      case 0: return int(0x20); // control
      case 1: return 0x20 + int(0x5f); // printable ASCII
      case 2: return 0x80 + int(0x780); // two UTF-8 bytes
      case 3: return 0x800 + int(0xd000); // BMP below the surrogates
      case 4: return 0xe000 + int(0x2000); // BMP above the surrogates
      default: return 0x10000 + int(0x100000); // astral: a surrogate pair in UTF-16
    }
  }

  const randomString = () => String.fromCodePoint(...Array.from({ length: int(10) }, codePoint));
  const string = () => (int(3) ? pick(STRINGS) : randomString());
  const key = () => (int(4) ? pick(KEYS) : randomString());

  /** Own property, even for "__proto__". */
  const set = (object, name, value) =>
    Object.defineProperty(object, name, { value, enumerable: true, writable: true, configurable: true });

  function value(depth) {
    switch (int(depth <= 0 ? 6 : 10)) {
      case 0: return null;
      case 1: return int(2) === 0;
      case 2: case 3: return number();
      case 4: case 5: return string();
      case 6: case 7: return object(depth - 1);
      default: return Array.from({ length: int(5) }, () => value(depth - 1));
    }
  }

  function object(depth) {
    const result = {};
    for (let i = int(6); i > 0; i--) set(result, key(), value(depth));
    // UTF-16 order here is astral, U+E000, U+FB33; code point order is not.
    if (int(10) === 0) for (const name of ["\ufb33", "\ud83d\ude02", "\ue000"]) set(result, name, number());
    return result;
  }

  function critic() {
    const result = { verdict: pick(["PASS", "PASS", "CORRECTED", "FLAGGED"]), reason: string() };
    if (result.verdict === "CORRECTED" && int(2)) {
      result.correction = { tool: pick(TOOLS), input: object(1) };
    }
    if (int(2)) {
      const cost = { inputTokens: int(100000), outputTokens: int(5000), model: pick(MODELS), latencyMs: int(30000) };
      // What a real critic reports: a few millionths of a dollar per token.
      if (int(4)) cost.costUsd = int(2) ? cost.inputTokens * 3e-7 + cost.outputTokens * 1.5e-6 : Math.abs(classes.below1e4());
      result.cost = cost;
    }
    return result;
  }

  async function ledger() {
    const result = new Ledger();
    let state = int(8) === 0 ? null : object(2);
    for (let i = 2 + int(5); i > 0; i--) {
      const next = int(8) === 0 ? null : object(2);
      const action = { tool: pick(TOOLS), input: object(2) };
      const output = int(6);
      if (output === 0) action.output = null; // null is a value...
      else if (output !== 1) action.output = value(2); // ...and 1 leaves the field out
      if (int(3) === 0) action.reversalStrategy = pick(["COMPENSATE", "RESTORE", "ESCALATE"]);
      if (action.reversalStrategy === "RESTORE") action.capturedState = int(4) === 0 ? null : value(2);
      await result.append(action, state, next, critic());
      state = next;
    }
    if (int(4) === 0) await result.rollbackTo(pick(result.getEntries()).id);
    return result.export();
  }

  return { ledger, int, numbers };
}

// ─── The two halves ─────────────────────────────────────────────────────────

async function write(directory, seed, count) {
  mkdirSync(directory, { recursive: true });
  const generator = makeGenerator(seed);
  let entries = 0;
  for (let i = 0; i < count; i++) {
    const exported = await generator.ledger();
    entries += exported.entries.length;
    const text = generator.int(2) ? JSON.stringify(exported) : JSON.stringify(exported, null, 2);
    writeFileSync(join(directory, `ledger-${String(i).padStart(5, "0")}.json`), text);
  }
  return { written: count, entries, numbers: generator.numbers };
}

function verify(directory) {
  const problems = [];
  const files = readdirSync(directory).filter((name) => name.endsWith(".json")).sort();
  let entries = 0;
  for (const name of files) {
    const text = readFileSync(join(directory, name), "utf8");
    const found = [];
    try {
      const ledger = JSON.parse(text);
      entries += ledger.entries.length;
      const chain = verifyChain(ledger.entries);
      if (!chain.valid) found.push(`chain is broken at entry ${chain.corruptedAt}`);
      for (const entry of ledger.entries) {
        for (const [side, hash] of [["before", entry.stateBefore], ["after", entry.stateAfter]]) {
          if (!Object.hasOwn(entry.snapshots, side)) continue; // no snapshot to hold the hash to
          if (sha256(serializeState(entry.snapshots[side])) !== hash) {
            found.push(`entry ${entry.sequence}: snapshots.${side} does not hash to its state hash`);
          }
        }
      }
      // A verifier that cannot fail proves nothing.
      if (found.length === 0 && ledger.entries.length > 0) {
        const tampered = JSON.parse(text).entries;
        tampered[0].critic.reason += "!";
        if (verifyChain(tampered).valid) found.push("a tampered copy still verified");
      }
    } catch (error) {
      found.push(`threw ${error.name}: ${error.message}`);
    }
    for (const problem of found) problems.push(`${name}: ${problem}`);
  }
  return { verified: files.length, entries, problems };
}

function python(interpreter, args) {
  const run = spawnSync(interpreter, [PYTHON_HALF, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.error) throw new Error(`could not start ${interpreter}: ${run.error.message}`);
  try {
    return JSON.parse(run.stdout.trim().split("\n").pop());
  } catch {
    throw new Error(`python/scripts/differential.py ${args[0]} failed (exit ${run.status}):\n${run.stderr || run.stdout}`);
  }
}

// ─── Run ────────────────────────────────────────────────────────────────────

const [command, target] = process.argv.slice(2);
const seed = process.env.SEED ? Number(process.env.SEED) : (Date.now() ^ (process.pid << 12)) >>> 0;
const count = Number(process.env.LEDGERS ?? 200);
if (!Number.isInteger(seed) || !Number.isInteger(count) || count < 1) {
  console.error("SEED and LEDGERS must be integers.");
  process.exit(2);
}

if (command === "write" && target) {
  console.log(JSON.stringify(await write(target, seed, count)));
} else if (command === "verify" && target) {
  const result = verify(target);
  console.log(JSON.stringify(result));
  process.exit(result.problems.length ? 1 : 0);
} else if (command === undefined) {
  const interpreter = process.env.PYTHON ?? "python3";
  const directory = mkdtempSync(join(tmpdir(), "map-differential-"));
  const fromTypeScript = join(directory, "typescript");
  const fromPython = join(directory, "python");
  const tally = (numbers) => Object.entries(numbers).map(([name, n]) => `${name} ${n}`).join(", ");

  console.log(`MAP cross-language differential: seed ${seed}, ${count} ledgers per implementation`);
  let failed = [];
  try {
    const wroteTypeScript = await write(fromTypeScript, seed, count);
    console.log(`  TypeScript wrote ${wroteTypeScript.written} ledgers, ${wroteTypeScript.entries} entries (${tally(wroteTypeScript.numbers)})`);
    const wrotePython = python(interpreter, ["write", fromPython, "--seed", String(seed), "--count", String(count)]);
    console.log(`  Python wrote ${wrotePython.written} ledgers, ${wrotePython.entries} entries (${tally(wrotePython.numbers)})`);

    const checks = [
      ["Python verifying TypeScript's ledgers", () => python(interpreter, ["verify", fromTypeScript])],
      ["TypeScript verifying Python's ledgers", () => verify(fromPython)],
      ["TypeScript verifying its own", () => verify(fromTypeScript)],
      ["Python verifying its own", () => python(interpreter, ["verify", fromPython])],
    ];
    for (const [label, run] of checks) {
      const result = run();
      const ok = result.problems.length === 0 && result.verified === count;
      console.log(`  ${ok ? "ok  " : "FAIL"} ${label}: ${result.verified} ledgers, ${result.entries} entries, ${result.problems.length} problems`);
      if (!ok) failed.push(...result.problems.slice(0, 10).map((problem) => `${label}: ${problem}`));
      if (!ok && result.verified !== count) failed.push(`${label}: expected ${count} ledgers, found ${result.verified}`);
    }
  } catch (error) {
    failed.push(error.message);
  }

  if (failed.length) {
    console.error(`\nFAILED\n${failed.map((line) => `  ${line}`).join("\n")}`);
    console.error(`\nThe ledgers are kept in ${directory}`);
    console.error(`Replay: SEED=${seed} LEDGERS=${count} npm run test:differential`);
    process.exit(1);
  }
  rmSync(directory, { recursive: true, force: true });
  console.log("PASS: each implementation verified every ledger the other wrote");
} else {
  console.error("Usage: node scripts/differential.mjs [write <dir> | verify <dir>]");
  process.exit(2);
}
