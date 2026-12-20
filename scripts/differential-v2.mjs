#!/usr/bin/env node
// =============================================================================
// Cross-language differential test for the v0.2 draft.
//
//   npm run build && npm run test:differential-v2
//
// The specification says two verifiers agree when they report the same
// findings (§11). This writes random workstreams, damages most of them, and
// has the TypeScript verifier and the Python verifier read the same files.
// Whatever a case holds, the two must say the same thing about it: the same
// result, the same findings in the same places, the same handoffs, roots and
// signers. Nothing here predicts what the right answer is. The frozen
// fixtures and the unit tests do that; this covers the ground between them.
//
// A case is built in up to five steps:
//
//   1. a workstream written with the real SignedLedger: people hand tasks to
//      agents, agents hand them on, hold actions for approval, roll back,
//      hand results back, and people review. Sometimes an actor breaks a rule
//      as it goes (a tool outside its scope, an approval used twice, a task
//      taken up in two ledgers).
//   2. one entry changed after the fact, and everything that follows it
//      linked and signed again: in its own ledger only (a ledger rewritten
//      after others saw it) or in every ledger (another history altogether).
//   3. records changed with nothing signed again: a hash, a signature, a
//      carried value, a carried copy, a record dropped or moved.
//   4. the text of a file changed: a number spelled another way, an escape,
//      a member given twice, nesting deeper than the limit, text that is not
//      JSON at all.
//   5. what the verifier is handed: a ledger left out or given twice, keys
//      missing, a key bound to someone else.
//
// About one case in six is left clean, and those must verify. About one in
// twelve is clean but for a ledger or a key withheld, and those must verify
// or be inconclusive, never broken.
//
// Damage drawn at random reaches a rare kind only by luck. So every damaged
// case also takes, in turn, the next kind on a list of every named kind in
// steps 1 to 5, half the time with nothing else. A kind that finds no place
// in a case waits for the next one, for up to 24 damaged cases, and one that
// needs a rollback or an approval steers the writer toward one. A run of
// 1,000 cases or more fails if some kind never found a place: a kind the
// writer stops making room for is reported, not skipped in silence.
//
// The seed is random and printed. To replay a failure:
//
//   SEED=<seed> CASES=<count> npm run test:differential-v2
//
// Environment: SEED (default: random), CASES (default 300), PYTHON (default:
// python3; it must be able to `import map.v2`, which needs the `cryptography`
// package), TALLY (set it to print how often each kind of damage was applied,
// tried and placed). The Python half is python/scripts/differential_v2.py.
// python/scripts/mutate_v2.py checks this test: it seeds bugs into the Python
// verifier one at a time and reports any this test misses.
//
// Both halves read a file with the reader of spec §12.1 (readJson, read_json).
// The plain readers of the two languages differ: on NaN, on an integer of
// thousands of digits, on text nested a thousand levels deep.
// =============================================================================

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeValues } from "./lib/random-json.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PYTHON_HALF = join(ROOT, "python", "scripts", "differential_v2.py");

let v2;
try {
  v2 = await import(pathToFileURL(join(ROOT, "dist", "v2", "index.js")).href);
} catch (error) {
  console.error(`Could not load dist/v2/index.js (${error.message}). Run \`npm run build\` first.`);
  process.exit(2);
}
const { SignedLedger, createSigner, keySetRow, keyPairFromSeed, signDetached, canonical, digest, verifyWorkstream, base64url, readJson } = v2;

const CHECKS = [
  "envelope", "shape", "ledger", "sequence", "chain", "hash", "signature", "content", "time", "citations",
  "closure", "lineage", "handoff", "cited-entry", "scope", "approval",
];
const TOOLS = ["plan.update", "budget.reforecast", "budget.transfer", "payroll.update", "notify", "archive"];
const LEDGER_NAMES = ["", "-ledger", " (ops)", "/2027", "-\u00e9\u00e8", "-\ud83d\udcd2", '-"q"', "-\u4e2d", ".json"];
const HEX = "0123456789abcdef";
// Encodings a library takes as a public key and that bind nobody: the points of small order, and second spellings of two of them.
const SMALL_ORDER = [
  `01${"00".repeat(31)}`, `ec${"ff".repeat(30)}7f`, "00".repeat(32), `${"00".repeat(31)}80`,
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  `ee${"ff".repeat(30)}7f`, `01${"00".repeat(30)}80`,
];
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const clone = (value) => JSON.parse(JSON.stringify(value));
/** Asked of a family of changes instead of a change: the names of all its changes, in order. */
const NAMES = Symbol("names");
// With TALLY set: for each kind of damage, how often it was tried, how often it found a place, how often applying it threw.
const TRIED = new Map();
const bump = (name, what) => {
  const row = TRIED.get(name) ?? { tried: 0, fitted: 0, threw: 0 };
  row[what]++;
  TRIED.set(name, row);
};
const encoder = new TextEncoder();

// ─── The cast ───────────────────────────────────────────────────────────────

/** A fixed set of people and agents. Their keys come from their names. */
async function cast() {
  const make = async (id, type) => {
    const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`map-v0.2-differential:${id}`)));
    const { publicJwk, privateJwk } = await keyPairFromSeed(seed);
    const signer = createSigner({ id, type }, privateJwk);
    return { id, type, signer, privateJwk, row: keySetRow(signer, publicJwk) };
  };
  const humans = await Promise.all(["dana@example.com", "omar@example.com", "li\u00e9n@example.com"].map((id) => make(id, "human")));
  const agents = await Promise.all(["hr-agent", "finance-agent", "payroll-agent", "audit-agent", "agent-\ud83e\udd16"].map((id) => make(id, "agent")));
  const service = await make("scheduler", "service");
  // Signs like anyone else, and no key set vouches for it.
  const stranger = await make("stranger@example.com", "human");
  const everyone = [...humans, ...agents, service, stranger];
  return { humans, agents, service, stranger, everyone, byId: new Map(everyone.map((one) => [one.id, one])) };
}

// ─── One workstream ─────────────────────────────────────────────────────────

/** What an actor may do wrong while the workstream is written. Each fires at most once in a case. */
const FAULTS = [
  "outOfScope", "noApproval", "reuseGrant", "ranOnRejection", "otherInput", "strangerApproves", "widen",
  "dropApproval", "longer", "skipAccept", "wrongRecipient", "secondLedgerAccept", "declineElsewhere",
  "doubleReturn", "workAfterReturn", "declineAfterAccept", "acceptAfterDecline", "noReturn", "noDelivery",
  "wrongLineage", "selfRoot", "strangerReviews", "expired", "foreignResult", "doubleAccept",
  "otherRunsIt", "runUnderNoTask", "otherTool",
];
// Faults that need an action held for approval, and faults that need a task passed on.
const APPROVAL_FAULTS = ["noApproval", "reuseGrant", "ranOnRejection", "otherInput", "strangerApproves", "otherRunsIt", "runUnderNoTask", "otherTool"];
const HANDOFF_FAULTS = ["widen", "dropApproval", "longer", "expired", "wrongRecipient", "secondLedgerAccept", "declineElsewhere", "acceptAfterDecline", "foreignResult", "noDelivery"];

class World {
  constructor(values, people, notes) {
    this.v = values;
    this.people = people;
    this.notes = notes;
    this.ledgers = new Map(); // ledger id → SignedLedger
    this.home = new Map(); // actor id → ledger id
    this.log = []; // every record in the order it was written: { ledger, index }
    this.faults = new Set();
    this.weak = new Map(); // kid → a key of small order to put in the key set in its place
    this.withheld = new Set(); // kids to leave out of the key set
    this.suffix = values.pick(LEDGER_NAMES);
    let now = Date.parse("2027-01-04T08:00:00.000Z") + values.int(300) * 86_400_000;
    this.clock = () => new Date((now += 1000 * (1 + values.int(90)))).toISOString();
    this.later = (ms) => new Date(now + ms).toISOString();
  }

  /** Whether any of these faults was chosen for the case and has not fired yet. */
  wants(names) {
    return names.some((name) => this.faults.has(name));
  }

  /** True once, when this fault was chosen for the case and the coin says now. */
  fault(name) {
    if (!this.faults.has(name) || this.v.int(2) === 0) return false;
    this.faults.delete(name);
    this.notes.push(`fault: ${name}`);
    return true;
  }

  ledger(id) {
    let ledger = this.ledgers.get(id);
    if (ledger === undefined) {
      ledger = new SignedLedger(id, this.clock);
      const append = ledger.append.bind(ledger);
      ledger.append = async (signer, draft) => {
        const record = await append(signer, draft);
        this.log.push({ ledger: id, index: record.entry.sequence });
        return record;
      };
      this.ledgers.set(id, ledger);
    }
    return ledger;
  }

  ledgerOf(actor) {
    if (!this.home.has(actor.id)) this.home.set(actor.id, `${actor.id}${this.suffix}`);
    return this.ledger(this.home.get(actor.id));
  }

  subset(items, atLeast = 0) {
    const chosen = items.filter(() => this.v.int(2) === 0);
    while (chosen.length < Math.min(atLeast, items.length)) {
      const more = this.v.pick(items);
      if (!chosen.includes(more)) chosen.push(more);
    }
    return chosen;
  }

  to(actor) {
    return this.v.int(4) === 0 ? { id: actor.id, kid: actor.signer.actor.kid } : { id: actor.id };
  }
}

/** Attempt a step. The writer refuses some things outright; that is not a failure of the test. */
async function attempt(world, what, step) {
  bump(`write: ${what}`, "tried");
  try {
    const done = await step();
    bump(`write: ${what}`, "fitted");
    return done;
  } catch (error) {
    world.notes.push(`refused (${what}): ${String(error.message).slice(0, 80)}`);
    return undefined;
  }
}

function actionInput(world, tool, task, extra = {}) {
  const { v } = world;
  const input = { tool, input: v.object(2), before: v.value(2), task, ...extra };
  if (!("after" in input) && v.int(6) !== 0) input.after = v.value(2);
  if (!("output" in input) && v.int(3) !== 0) input.output = v.int(8) === 0 ? null : v.value(2);
  if (!("reversal" in input) && v.int(2) === 0) {
    input.reversal = { strategy: v.pick(["RESTORE", "COMPENSATE"]) };
    if (v.int(2) === 0) input.reversal.captured = v.value(2);
  }
  if (v.int(3) === 0) {
    input.critic = { verdict: v.pick(["PASS", "PASS", "CORRECTED", "FLAGGED"]), reason: v.string() };
    if (v.int(3) === 0) input.critic.model = v.pick(["critic-small", "critic-large"]);
    if (input.critic.verdict === "CORRECTED" && v.int(2) === 0) input.critic.correction = { tool: v.pick(TOOLS), input: v.object(1) };
  }
  if (v.int(4) === 0) input.goal = v.string();
  if (v.int(5) === 0) input.shown = [v.value(2), v.string()];
  if (v.int(7) === 0) input.withhold = true;
  if (task === undefined) delete input.task;
  return input;
}

/** An agent takes up a task, works under it, and hands it back. Returns its RETURN, if it wrote one. */
async function work(world, agent, task, source, depth) {
  const { v, people } = world;
  const ledger = world.ledgerOf(agent);
  const scope = task.entry.body.scope;
  const needsApproval = task.entry.body.approval ?? [];
  const free = scope.filter((tool) => !needsApproval.includes(tool));
  const head = () => (v.int(2) === 0 ? source.newest : undefined);

  // A decline is rare, unless the case is about what can follow one.
  if (v.int(world.faults.has("acceptAfterDecline") ? 2 : 14) === 0) {
    const declined = await attempt(world, "decline", () => ledger.return(agent.signer, task, { status: "declined" }));
    if (world.fault("acceptAfterDecline")) await attempt(world, "accept after declining", () => ledger.accept(agent.signer, { record: task }));
    return declined;
  }
  if (world.fault("wrongRecipient")) {
    const other = v.pick(people.agents.filter((one) => one.id !== agent.id));
    await attempt(world, "someone else accepts", () => world.ledgerOf(other).accept(other.signer, { record: task, head: head() }));
  }
  if (!world.fault("skipAccept")) await attempt(world, "accept", () => ledger.accept(agent.signer, { record: task, head: head() }));
  if (world.fault("doubleAccept")) await attempt(world, "accept again", () => ledger.accept(agent.signer, { record: task }));
  if (world.fault("secondLedgerAccept")) {
    await attempt(world, "accept in a second ledger", () => world.ledger(`${ledger.id}#2`).accept(agent.signer, { record: task, head: head() }));
  }
  if (world.fault("declineElsewhere")) {
    await attempt(world, "decline in a second ledger", () => world.ledger(`${ledger.id}#2`).return(agent.signer, task, { status: "declined" }));
  }

  const done = []; // actions that ran under this task and can be reversed
  for (let steps = v.int(4) + (depth === 0 ? 2 : 0); steps > 0; steps--) {
    // Most moves are chosen at random. A fault waiting for its situation makes that situation likelier, as does
    // damage that needs a rollback or an approval to change;
    // so does work that can be reversed, and the top of the workstream passes work on more often, so that
    // most workstreams span several ledgers.
    let move;
    if ((world.wants(APPROVAL_FAULTS) || world.needs === "approval") && v.int(2) === 0) move = 3;
    else if (world.wants(HANDOFF_FAULTS) && depth < 2 && v.int(2) === 0) move = 5;
    else if (world.needs === "rollback" && done.length > 0) move = 6;
    else if (world.needs === "rollback" && v.int(2) === 0) move = 0;
    else if (done.length > 0 && v.int(4) === 0) move = 6;
    else if (depth === 0 && v.int(3) === 0) move = 5;
    else move = v.int(9);
    if (move <= 2) {
      // an action that needs nobody's say-so
      const tool = world.fault("outOfScope") ? v.pick(TOOLS.filter((one) => !scope.includes(one)).concat("format.disk")) : v.pick(free);
      if (tool === undefined) continue;
      const input = actionInput(world, tool, task);
      if (world.fault("wrongLineage")) {
        // The helper always writes the right lineage, so this one is written by hand.
        const lineage = v.pick([[agent.id], [...task.entry.lineage.slice(1), agent.id], [...task.entry.lineage, "ghost", agent.id]]);
        await attempt(world, "wrong lineage", () =>
          ledger.append(agent.signer, {
            kind: "ACTION",
            body: { tool, input: digest(input.input), outcome: "executed", stateBefore: digest(input.before), stateAfter: digest(input.before) },
            intent: { taskRef: task.hash },
            lineage,
            refs: task.entry.ledger === ledger.id ? [] : [{ ledger: task.entry.ledger, entryHash: task.hash }],
          })
        );
        continue;
      }
      const record = await attempt(world, "action", () => ledger.action(agent.signer, input));
      if (record !== undefined && input.reversal !== undefined) done.push({ record, strategy: input.reversal.strategy });
    } else if (move === 3 || move === 4) {
      // an action a person has to approve first
      const escalate = needsApproval.length === 0 || v.int(4) === 0;
      const tool = escalate ? v.pick(scope) : v.pick(needsApproval);
      if (tool === undefined) continue;
      const shared = { input: v.object(2), before: v.value(2) };
      if (escalate) shared.reversal = { strategy: "ESCALATE" };
      if (world.fault("noApproval")) {
        await attempt(world, "run with no approval", () => ledger.action(agent.signer, actionInput(world, tool, task, shared)));
        continue;
      }
      const held = await attempt(world, "hold", () => ledger.action(agent.signer, { tool, ...shared, outcome: "held", task, ...(escalate ? { reversal: shared.reversal } : {}) }));
      if (held === undefined) continue;
      const approver = world.fault("strangerApproves") ? people.stranger : v.pick(people.humans);
      const decision = v.int(5) === 0 ? "rejected" : "approved";
      const approval = await attempt(world, "approve", () => ledger.approve(approver.signer, held, decision, v.int(3) === 0 ? v.string() : undefined));
      if (approval === undefined) continue;
      if (decision === "approved" || world.fault("ranOnRejection")) {
        const run = world.fault("otherInput") ? { ...shared, input: v.object(2) } : shared;
        // Someone the approval was not given to runs it; or the actor runs it outside the task it was held under.
        const runner = world.fault("otherRunsIt") ? v.pick(people.agents.filter((one) => one.id !== agent.id)) : agent;
        const under = escalate && world.fault("runUnderNoTask") ? undefined : task;
        // Another tool that would also need approval, run on the approval given for this one.
        const others = (escalate ? scope : needsApproval).filter((one) => one !== tool);
        const runTool = others.length > 0 && world.fault("otherTool") ? v.pick(others) : tool;
        await attempt(world, "run with approval", () => ledger.action(runner.signer, actionInput(world, runTool, under, { ...run, approval })));
        if (world.fault("reuseGrant")) {
          await attempt(world, "run again on one approval", () => ledger.action(agent.signer, actionInput(world, tool, task, { ...shared, approval })));
        }
      }
    } else if (move === 5 && depth < 2) {
      // pass part of the task on
      const other = v.pick(people.agents.filter((one) => one.id !== agent.id));
      let subScope = world.subset(scope, 1);
      if (world.fault("widen")) subScope = [...subScope, v.pick(TOOLS.filter((one) => !scope.includes(one)).concat("format.disk"))];
      let subApproval = needsApproval.filter((tool) => subScope.includes(tool));
      if (v.int(3) === 0) subApproval = [...new Set([...subApproval, ...world.subset(subScope)])];
      if (world.fault("dropApproval")) subApproval = subApproval.slice(1);
      const handoff = { to: world.to(other), task: v.value(2), scope: subScope, under: task };
      if (subApproval.length > 0 || v.int(4) === 0) handoff.approval = subApproval;
      const limit = task.entry.body.expires;
      if (limit !== undefined) {
        // Passed on with the same limit; or, as a fault, a later one or none at all.
        const passed = world.fault("longer") ? v.pick([world.later(400 * 86_400_000), undefined]) : limit;
        if (passed !== undefined) handoff.expires = passed;
      } else if (v.int(6) === 0) {
        handoff.expires = world.fault("expired") ? world.later(500) : world.later(30 * 86_400_000);
      }
      if (v.int(5) === 0) handoff.goal = v.string();
      if (v.int(8) === 0) handoff.withhold = true;
      const sub = await attempt(world, "handoff", () => ledger.handoff(agent.signer, handoff));
      if (sub === undefined) continue;
      const answer = await work(world, other, sub, ledger, depth + 1);
      if (answer !== undefined && !world.fault("noDelivery")) {
        const taker = world.fault("foreignResult") ? v.pick(people.agents.filter((one) => one.id !== agent.id)) : agent;
        const into = taker === agent ? ledger : world.ledgerOf(taker);
        await attempt(world, "take delivery", () =>
          into.acceptResult(taker.signer, { record: answer, head: v.int(2) === 0 ? world.ledgerOf(other).newest : undefined }, sub)
        );
      }
    } else if (move === 6 && done.length > 0) {
      // reverse some of what was done, newest first
      const from = v.int(done.length);
      const reversed = done.splice(from).reverse();
      const failed = reversed.length > 1 && v.int(4) === 0 ? reversed.pop() : undefined;
      await attempt(world, "rollback", () =>
        ledger.rollback(agent.signer, {
          target: (failed ?? reversed[reversed.length - 1]).record,
          reversed: reversed.map(({ record, strategy }) => (v.int(2) === 0 ? { entry: record, strategy, result: v.value(1) } : { entry: record, strategy })),
          ...(failed ? { failed: { entry: failed.record, reason: v.string() } } : {}),
          after: v.value(2),
          task,
          withhold: v.int(6) === 0,
        })
      );
    } else if (move === 7) {
      // a checkpoint that witnesses where the task came from
      await attempt(world, "checkpoint", () => ledger.checkpoint(agent.signer, source.id === ledger.id || source.newest === undefined ? [] : [{ record: source.newest }]));
    } else if (move === 8) {
      // work of its own, under no task
      await attempt(world, "action under no task", () => ledger.action(agent.signer, actionInput(world, v.pick(TOOLS), undefined)));
    }
  }

  if (world.fault("noReturn")) return undefined;
  const status = world.fault("declineAfterAccept") ? "declined" : v.pick(["completed", "completed", "completed", "failed"]);
  const answer = { status };
  if (v.int(3) !== 0) answer.result = v.value(2);
  if (v.int(6) === 0) answer.withhold = true;
  const returned = await attempt(world, "return", () => ledger.return(agent.signer, task, answer));
  if (world.fault("doubleReturn")) await attempt(world, "return again", () => ledger.return(agent.signer, task, { status: "failed" }));
  if (world.fault("workAfterReturn")) await attempt(world, "work after returning", () => ledger.action(agent.signer, actionInput(world, v.pick(scope) ?? "notify", task)));
  return returned;
}

/** Write one workstream and return the world it was written in. */
async function workstream(values, people, notes, fault, needs) {
  const world = new World(values, people, notes);
  world.needs = needs; // what the damage this case takes in turn needs to find: "rollback" or "approval"
  const { v } = world;
  if (v.int(3) !== 0) {
    for (let count = 1 + v.int(2); count > 0; count--) world.faults.add(v.pick(FAULTS));
  }
  if (fault !== undefined) world.faults.add(fault);

  const boss = v.pick(people.humans);
  const first = v.pick(people.agents);
  const ledger = world.ledgerOf(first);
  const scope = world.subset(TOOLS, 1);
  const handoff = { to: world.to(first), task: v.value(2), scope, approval: world.subset(scope) };
  if (v.int(5) === 0) handoff.expires = world.later(60 * 86_400_000);
  if (v.int(3) === 0) handoff.goal = v.string();
  const root = await ledger.handoff(boss.signer, handoff);
  const answer = await work(world, first, root, ledger, 0);
  if (answer !== undefined && v.int(8) !== 0) {
    await attempt(world, "the person takes delivery", () => ledger.acceptResult(boss.signer, { record: answer }, root));
  }
  if (world.fault("selfRoot")) {
    // An agent starts a task of its own: a second place where authority begins.
    const other = v.pick(people.agents.filter((one) => one.id !== first.id));
    const own = await attempt(world, "an agent's own root", () => ledger.handoff(first.signer, { to: { id: other.id }, task: v.value(1), scope: [v.pick(TOOLS)] }));
    if (own !== undefined) await work(world, other, own, ledger, 2);
  }

  // Afterwards: people look, ledgers witness each other, some are closed.
  const all = [...world.ledgers.values()];
  for (const one of all) {
    const length = one.getRecords().length;
    for (let reviews = length > 0 ? v.int(3) : 0; reviews > 0; reviews--) {
      const to = v.int(one.getRecords().length);
      const reviewer = world.fault("strangerReviews") ? people.stranger : v.pick(people.humans);
      await attempt(world, "review", () => one.review(reviewer.signer, { from: v.int(to + 1), to, verdict: v.pick(["accepted", "accepted", "disputed"]), note: v.int(3) === 0 ? v.string() : undefined }));
    }
    if (v.int(3) === 0 && all.length > 1) {
      const other = v.pick(all.filter((candidate) => candidate !== one));
      const signer = v.pick([...people.agents, people.service]).signer;
      if (other.newest !== undefined) await attempt(world, "witness", () => one.checkpoint(signer, [{ record: v.pick(other.getRecords()), head: other.newest }]));
    }
    if (v.int(2) === 0) await attempt(world, "close", () => one.close(v.pick([...people.agents, ...people.humans]).signer));
  }
  return world;
}

// ─── Changing a history after it was written ────────────────────────────────

const randomDigest = (v) => Array.from({ length: 64 }, () => HEX[v.int(16)]).join("");

/** Hash and sign an entry as it stands, with the key of whoever it names. */
async function sealAsWritten(entry, people, content, previous) {
  let payload;
  try {
    payload = canonical(entry);
  } catch {
    // No canonical form, so nothing to hash: the record keeps what it had.
    return { entry, hash: previous.hash, sig: previous.sig, ...(content === undefined ? {} : { content }) };
  }
  const who = people.byId.get(entry?.actor?.id) ?? people.stranger;
  const kid = typeof entry?.actor?.kid === "string" ? entry.actor.kid : "none";
  const record = { entry, hash: digest(entry), sig: await signDetached(payload, who.privateJwk, kid) };
  if (content !== undefined) record.content = content;
  return record;
}

/** Replace every cited hash that was signed again. Returns whether anything changed. */
function recite(node, remap) {
  let changed = false;
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      if (typeof item === "string" && remap.has(item)) {
        node[i] = remap.get(item).hash;
        changed = true;
      } else if (typeof item === "object" && item !== null) changed = recite(item, remap) || changed;
    });
  } else if (typeof node === "object" && node !== null) {
    for (const key of Object.keys(node)) {
      const item = node[key];
      if (typeof item === "string" && remap.has(item)) {
        node[key] = remap.get(item).hash;
        changed = true;
      } else if (typeof item === "object" && item !== null) changed = recite(item, remap) || changed;
    }
  }
  return changed;
}

/**
 * Change one entry and sign again whatever has to follow from that.
 * `everywhere` rewrites every ledger into a history where the change was
 * there from the start; without it only the changed ledger is rewritten, and
 * the others still cite and carry what they saw.
 */
async function rewrite(world, exports, at, change, everywhere) {
  const remap = new Map(); // old hash → the record signed again
  const resealedFrom = new Map(); // ledger → first index signed again
  const start = world.log.findIndex((one) => one.ledger === at.ledger && one.index === at.index);
  for (const { ledger, index } of world.log.slice(start)) {
    const records = exports.get(ledger).records;
    const record = records[index];
    if (record === undefined) continue;
    const entry = clone(record.entry);
    let touched = false;
    if (ledger === at.ledger && index === at.index) {
      change(entry);
      touched = true;
    } else if (resealedFrom.has(ledger)) {
      entry.parentHash = records[index - 1].hash;
      touched = true;
    }
    if (everywhere || ledger === at.ledger) {
      for (const part of ["intent", "body", "refs"]) {
        if (typeof entry[part] === "object" && entry[part] !== null && recite(entry[part], remap)) touched = true;
      }
    }
    let content = record.content;
    if (everywhere && content?.cited !== undefined) {
      content = { ...content, cited: content.cited.map((copy) => (remap.has(copy.hash) ? bare(remap.get(copy.hash)) : copy)) };
    }
    if (!touched) {
      if (content !== record.content) records[index] = { ...record, content };
      continue;
    }
    const sealed = await sealAsWritten(entry, world.people, content, record);
    remap.set(record.hash, sealed);
    records[index] = sealed;
    if (!resealedFrom.has(ledger)) resealedFrom.set(ledger, index);
  }
}

const bare = (record) => ({ entry: record.entry, hash: record.hash, sig: record.sig });

/**
 * Changes to one entry, each with the entries it fits. A change is chosen
 * first and then a place it fits, so that a change aimed at a rare kind of
 * entry comes up as often as any other. `everywhere: true` makes the rewrite
 * reach every ledger, for a change that is only interesting if the entries
 * that cite the changed one follow it.
 */
function entryChanges(world, exports) {
  const { v, people } = world;
  const everyRecord = () =>
    [...exports.values()].flatMap((one) => (Array.isArray(one.records) ? one.records : [])).filter((record) => record?.entry);
  const hashOf = (kind) => {
    const found = everyRecord().filter((record) => kind === undefined || record.entry.kind === kind);
    return found.length > 0 ? v.pick(found).hash : randomDigest(v);
  };
  const before = (at, test) => exports.get(at.ledger).records.slice(0, at.index).filter((record) => record?.entry && test(record.entry));
  const elsewhere = (at) => everyRecord().filter((record) => record.entry.ledger !== at.ledger);
  const under = (hash) => everyRecord().filter((record) => record.entry.intent?.taskRef === hash && record.entry.kind !== "RETURN");
  const otherId = (id) => v.pick(people.everyone.filter((one) => one.id !== id)).id;
  const stamp = (ms) => new Date(Date.parse("2026-06-01T00:00:00.000Z") + ms).toISOString();
  const nested = (levels) => (levels === 0 ? 0 : [nested(levels - 1)]);
  const notHeldAction = (entry) => !(entry.kind === "ACTION" && entry.body?.outcome === "held");
  const is = (...kinds) => (e) => kinds.includes(e.kind);
  const always = () => true;
  const withRefs = (e) => Array.isArray(e.refs) && e.refs.length > 0;
  const carries = (at, hash) => Array.isArray(at.record?.content?.cited) && at.record.content.cited.some((copy) => copy?.hash === hash);
  const tidy = (e) => {
    if (e.intent !== undefined && Object.keys(e.intent).length === 0) delete e.intent;
    if (Array.isArray(e.refs) && e.refs.length === 0) delete e.refs;
  };

  return [
    // ── any entry ──
    {
      // §9.1: under no task, the lineage is the actor alone.
      name: "an entry under no task given a lineage longer than its actor",
      fits: (e) => e.intent?.taskRef === undefined && Array.isArray(e.lineage) && typeof e.actor?.id === "string",
      apply: (e) => { e.lineage = v.pick([[v.pick(people.everyone).id, e.actor.id], ["ghost", ...e.lineage], [...e.lineage, e.actor.id]]); },
    },
    { name: "lineage changed", fits: always, apply: (e) => { e.lineage = v.pick([e.lineage.slice(1), [...e.lineage, "ghost"], ["ghost", ...e.lineage], [e.actor.id], []]); } },
    { name: "taskRef changed", fits: (e) => e.intent?.taskRef !== undefined, apply: (e) => { if (v.int(2)) delete e.intent.taskRef; else e.intent.taskRef = hashOf(v.pick(["HANDOFF", "HANDOFF", undefined])); tidy(e); } },
    { name: "taskRef set to some handoff", fits: always, apply: (e) => { e.intent = { ...(e.intent ?? {}), taskRef: hashOf("HANDOFF") }; } },
    {
      name: "taskRef names an earlier record of this ledger that is not a handoff",
      fits: (e, at) => !(e.kind === "ACCEPT" && e.body.as === "task") && before(at, (x) => x.kind !== "HANDOFF").length > 0,
      apply: (e, at) => { const hash = v.pick(before(at, (x) => x.kind !== "HANDOFF")).hash; e.intent = { ...(e.intent ?? {}), taskRef: hash }; if (e.kind === "RETURN") e.body.handoff = hash; },
    },
    { name: "grantRef removed", fits: (e) => e.intent?.grantRef !== undefined, apply: (e) => { delete e.intent.grantRef; tidy(e); } },
    { name: "actor type changed", fits: always, apply: (e) => { e.actor.type = v.pick(["agent", "human", "service"].filter((type) => type !== e.actor.type)); } },
    { name: "signed by someone else", fits: always, apply: (e) => { const id = otherId(e.actor.id); e.actor.id = id; if (v.int(2)) e.actor.kid = people.byId.get(id).signer.actor.kid; e.lineage[e.lineage.length - 1] = id; } },
    { name: "kid changed", fits: always, apply: (e) => { e.actor.kid = v.pick(["unknown-key", people.stranger.signer.actor.kid, v.pick(people.everyone).signer.actor.kid]); } },
    { name: "onBehalfOf changed", fits: always, apply: (e) => { if (v.int(2)) e.actor.onBehalfOf = v.string() || "x"; else delete e.actor.onBehalfOf; } },
    {
      name: "an empty name",
      fits: always,
      apply: (e) => {
        const pick = v.int(4);
        if (pick === 0) { e.actor.id = ""; e.lineage[e.lineage.length - 1] = ""; }
        else if (pick === 1) e.lineage = ["", ...e.lineage];
        else if (pick === 2) e.actor.kid = "";
        else if (e.kind === "ACTION") e.body.tool = "";
        else if (e.kind === "HANDOFF") e.body.scope = [...e.body.scope, ""];
        else e.actor.onBehalfOf = "";
      },
    },
    { name: "timestamp changed", fits: always, apply: (e) => { e.timestamp = v.pick([stamp(v.int(1000) * 1000), stamp(900 * 86_400_000), "2027-01-04T08:00:00Z", "2027-01-04 08:00:00.000Z", 5]); } },
    { name: "sequence changed", fits: always, apply: (e) => { e.sequence = v.pick([e.sequence + 1, e.sequence - 1, 0, 1.5, -1, 2 ** 53, "3"]); } },
    { name: "parentHash changed", fits: always, apply: (e) => { e.parentHash = v.pick([randomDigest(v), "0".repeat(64), "ABC", hashOf()]); } },
    { name: "ledger id changed", fits: always, apply: (e) => { e.ledger = v.pick([`${e.ledger}x`, "", "x".repeat(129), "\ud83d\ude00".repeat(128), "\ud83d\ude00".repeat(129), 7]); } },
    { name: "version changed", fits: always, apply: (e) => { e.v = v.pick(["0.3", "0.1", 0.2, "0.2 "]); } },
    { name: "kind changed", fits: always, apply: (e) => { e.kind = v.pick(["NOTE", "action", ...["ACTION", "HANDOFF", "ACCEPT", "RETURN", "APPROVAL", "REVIEW", "ROLLBACK", "HEAD"].filter((kind) => kind !== e.kind)]); } },
    { name: "a member removed", fits: always, apply: (e) => { delete e[v.pick(["v", "ledger", "sequence", "parentHash", "timestamp", "kind", "actor", "lineage", "body"])]; } },
    { name: "an unknown member added", fits: always, apply: (e) => { v.set(e, v.pick(["extra", "status", "approval", "__proto__", "constructor", "hash"]), v.value(1)); } },
    { name: "ext added", fits: always, apply: (e) => { e.ext = v.object(2); if (v.int(3) === 0) v.set(e.ext, "__proto__", v.value(1)); } },
    // §5: the entry is depth 0, ext 1, and the outermost of these arrays 2. 62 arrays still have a canonical form; 63 do not.
    { name: "ext nested to the limit", fits: always, apply: (e) => { e.ext = { deep: nested(v.pick([61, 62, 63, 64])) }; } },
    { name: "an unknown body member added", fits: always, apply: (e) => { v.set(e.body, v.pick(["extra", "__proto__", "toString"]), v.value(1)); } },
    {
      name: "refs changed",
      fits: withRefs,
      apply: (e) => {
        const pick = v.int(5);
        if (pick === 0) delete e.refs;
        else if (pick === 1) e.refs = e.refs.slice(1);
        else if (pick === 2) e.refs[0].ledger = v.pick([`${e.refs[0].ledger}?`, "nowhere"]);
        else if (pick === 3) e.refs[0].head = hashOf();
        else e.refs[0].entryHash = hashOf();
        tidy(e);
      },
    },
    { name: "a refs row that names its own ledger", fits: withRefs, apply: (e) => { v.pick(e.refs).ledger = e.ledger; } },
    {
      // §9.2: the row names a ledger the verifier was not handed, and the signed copy that travels with it says another.
      name: "a refs row moved to a ledger not supplied, its copy still carried",
      fits: (e, at) => withRefs(e) && e.refs.some((row) => carries(at, row.entryHash)),
      apply: (e, at) => { const row = v.pick(e.refs.filter((one) => carries(at, one.entryHash))); row.ledger = v.pick(["nowhere", `${row.ledger}-archive`]); },
    },
    {
      name: "a refs row that names another supplied ledger, which does not hold the entry",
      fits: (e) => withRefs(e) && exports.size > 2,
      apply: (e) => { const row = v.pick(e.refs); row.ledger = v.pick([...exports.keys()].filter((id) => id !== row.ledger && id !== e.ledger)); },
    },
    {
      name: "a witness row added",
      fits: (e, at) => elsewhere(at).length > 0,
      apply: (e, at) => {
        const other = v.pick(elsewhere(at)).entry.ledger;
        const records = exports.get(other).records.filter((record) => record?.entry);
        const [cited, head] = [v.pick(records), v.pick(records)];
        e.refs = [...(e.refs ?? []), v.int(2) ? { ledger: other, entryHash: cited.hash, head: head.hash } : { ledger: other, entryHash: cited.hash }];
      },
    },
    {
      // §3.6: these name an entry of the same ledger. A refs row that finds the entry elsewhere does not make it one.
      name: "a same-ledger citation pointed into another ledger, with a refs row for it",
      fits: (e, at) => ["ACTION", "APPROVAL", "REVIEW", "ROLLBACK"].includes(e.kind) && elsewhere(at).length > 0,
      apply: (e, at) => {
        const target = v.pick(elsewhere(at));
        if (e.kind === "ACTION") {
          if (v.int(2)) e.intent = { ...(e.intent ?? {}), grantRef: target.hash };
          else e.body.corrects = target.hash;
        } else if (e.kind === "APPROVAL") e.body.subject = target.hash;
        else if (e.kind === "REVIEW") e.body.toHash = target.hash;
        else v.pick(e.body.reversed).entry = target.hash;
        e.refs = [...(e.refs ?? []), { ledger: target.entry.ledger, entryHash: target.hash }];
      },
    },
    // ── ACTION ──
    { name: "tool renamed", fits: is("ACTION"), apply: (e) => { e.body.tool = v.pick([...TOOLS, "format.disk"]); } },
    { name: "grantRef set", fits: is("ACTION"), apply: (e) => { e.intent = { ...(e.intent ?? {}), grantRef: hashOf(v.pick(["APPROVAL", "APPROVAL", undefined])) }; } },
    {
      name: "grantRef names an earlier record of this ledger that is not an approval",
      fits: (e, at) => e.kind === "ACTION" && before(at, (x) => x.kind !== "APPROVAL").length > 0,
      apply: (e, at) => { e.intent = { ...(e.intent ?? {}), grantRef: v.pick(before(at, (x) => x.kind !== "APPROVAL")).hash }; },
    },
    {
      name: "outcome changed",
      fits: is("ACTION"),
      apply: (e) => {
        e.body.outcome = v.pick(["executed", "failed", "held"].filter((one) => one !== e.body.outcome));
        if (e.body.outcome === "held") { delete e.body.output; e.body.stateAfter = e.body.stateBefore; }
      },
    },
    { name: "a held action with an output", fits: is("ACTION"), apply: (e) => { e.body.outcome = "held"; e.body.stateAfter = e.body.stateBefore; e.body.output = e.body.output ?? randomDigest(v); } },
    { name: "a held action that changes the state", fits: is("ACTION"), apply: (e) => { e.body.outcome = "held"; delete e.body.output; e.body.stateAfter = randomDigest(v); } },
    { name: "reversal changed", fits: is("ACTION"), apply: (e) => { e.body.reversal = { strategy: v.pick(["ESCALATE", "ESCALATE", "RESTORE", "UNDO"]) }; } },
    { name: "corrects set", fits: is("ACTION"), apply: (e) => { e.body.corrects = hashOf(v.pick(["ACTION", undefined])); } },
    {
      name: "corrects names an earlier record of another kind",
      fits: (e, at) => e.kind === "ACTION" && before(at, (x) => x.kind !== "ACTION").length > 0,
      apply: (e, at) => { e.body.corrects = v.pick(before(at, (x) => x.kind !== "ACTION")).hash; },
    },
    { name: "input digest changed", fits: is("ACTION"), apply: (e) => { e.body.input = v.pick([randomDigest(v), "abc", { fte: 1 }]); } },
    // ── HANDOFF ──
    { name: "handoff addressed elsewhere", fits: is("HANDOFF"), apply: (e) => { e.body.to = v.pick([{ id: otherId(e.body.to.id) }, { id: e.body.to.id, kid: "another-key" }, { id: "" }, e.body.to.id]); } },
    { name: "scope changed", fits: is("HANDOFF"), apply: (e) => { e.body.scope = v.pick([[...e.body.scope, "format.disk"], e.body.scope.slice(1), [], "all"]); } },
    { name: "a scope that names a tool twice", fits: (e) => e.kind === "HANDOFF" && e.body.scope.length > 0, apply: (e) => { e.body.scope = [...e.body.scope, v.pick(e.body.scope)]; } },
    {
      name: "approval list changed",
      fits: is("HANDOFF"),
      apply: (e) => { e.body.approval = v.pick([[], [...(e.body.approval ?? []), "format.disk"], e.body.scope.slice(0, 1), undefined]); if (e.body.approval === undefined) delete e.body.approval; },
    },
    { name: "an approval list that names a tool twice", fits: (e) => e.kind === "HANDOFF" && (e.body.approval ?? []).length > 0, apply: (e) => { e.body.approval = [...e.body.approval, v.pick(e.body.approval)]; } },
    { name: "expires changed", fits: is("HANDOFF"), apply: (e) => { e.body.expires = v.pick([stamp(0), stamp(2000 * 86_400_000), "never", undefined]); if (e.body.expires === undefined) delete e.body.expires; } },
    {
      // §9.1 rule 5: an entry dated at the instant of expiry is not after it.
      name: "a handoff that expires at the very moment of an entry under it",
      everywhere: true,
      fits: (e, at) => e.kind === "HANDOFF" && under(at.record.hash).length > 0,
      apply: (e, at) => { e.body.expires = v.pick(under(at.record.hash)).entry.timestamp; },
    },
    // ── the other kinds ──
    {
      // An earlier handoff of this ledger, so the citation resolves and the kind is what fails.
      name: "a handoff accepted as a result",
      fits: (e, at) => e.kind === "ACCEPT" && before(at, (x) => x.kind === "HANDOFF").length > 0,
      apply: (e, at) => { e.body.as = "result"; e.body.accepts = v.pick(before(at, (x) => x.kind === "HANDOFF")).hash; },
    },
    { name: "accept changed", fits: is("ACCEPT"), apply: (e) => { if (v.int(2)) e.body.as = e.body.as === "task" ? "result" : "task"; else e.body.accepts = hashOf(v.pick(["HANDOFF", "RETURN", undefined])); } },
    {
      // A result someone took delivery of, signed again everywhere, so the delivery still finds it.
      name: "a result handed back by another agent, under that agent's own key",
      everywhere: true,
      fits: (e, at) => e.kind === "RETURN" && e.body.status !== "declined" && everyRecord().some((record) => record.entry.kind === "ACCEPT" && record.entry.body?.accepts === at.record.hash),
      apply: (e) => {
        const other = v.pick(people.agents.filter((one) => one.id !== e.actor.id));
        e.actor = { ...e.actor, id: other.id, kid: people.byId.get(other.id).signer.actor.kid };
        e.lineage[e.lineage.length - 1] = other.id;
      },
    },
    { name: "return changed", fits: is("RETURN"), apply: (e) => { if (v.int(2)) e.body.status = v.pick(["completed", "failed", "declined", "done"].filter((one) => one !== e.body.status)); else e.body.handoff = hashOf(v.pick(["HANDOFF", undefined])); } },
    { name: "approval changed", fits: is("APPROVAL"), apply: (e) => { if (v.int(2)) e.body.decision = e.body.decision === "approved" ? "rejected" : "approved"; else e.body.subject = hashOf(v.pick(["ACTION", undefined])); } },
    {
      name: "an approval of an earlier record that is not a held action",
      fits: (e, at) => e.kind === "APPROVAL" && before(at, notHeldAction).length > 0,
      apply: (e, at) => { e.body.subject = v.pick(before(at, notHeldAction)).hash; },
    },
    {
      name: "review range changed",
      fits: is("REVIEW"),
      apply: (e) => {
        const pick = v.int(3);
        if (pick === 0) e.body.to = e.sequence + v.int(3);
        else if (pick === 1) e.body.toHash = hashOf();
        else e.body.from = v.pick([0, -1, 0.5, 2 ** 53]);
      },
    },
    { name: "a review that ends before it starts", fits: is("REVIEW"), apply: (e) => { e.body.from = e.body.to + 1; } },
    {
      name: "rollback changed",
      needs: "rollback",
      fits: is("ROLLBACK"),
      apply: (e) => {
        const pick = v.int(4);
        if (pick === 0) e.body.target = hashOf();
        else if (pick === 1) e.body.reversed.reverse();
        else if (pick === 2) e.body.reversed.push({ entry: hashOf(v.pick(["ACTION", "HANDOFF"])), strategy: "RESTORE" });
        else e.body.failed = { entry: hashOf("ACTION"), reason: v.string() };
      },
    },
    {
      name: "a rollback of an earlier record that is not an action",
      needs: "rollback",
      fits: (e, at) => e.kind === "ROLLBACK" && e.body.reversed.length > 0 && before(at, (x) => x.kind !== "ACTION").length > 0,
      apply: (e, at) => { v.pick(e.body.reversed).entry = v.pick(before(at, (x) => x.kind !== "ACTION")).hash; },
    },
    { name: "head changed", fits: is("HEAD"), apply: (e) => { if (e.body.final) delete e.body.final; else e.body.final = v.pick([true, true, false, 1]); } },
    { name: "a checkpoint made a closing HEAD", fits: (e) => e.kind === "HEAD" && e.body.final !== true, apply: (e) => { e.body.final = true; } },
    {
      // §8: the first closing HEAD closes the ledger, and a later one does not move the close.
      name: "a checkpoint made a closing HEAD in a ledger closed after it",
      fits: (e, at) =>
        e.kind === "HEAD" &&
        e.body.final !== true &&
        exports.get(at.ledger).records.slice(at.index + 1).some((record) => record?.entry?.kind === "HEAD" && record.entry.body?.final === true),
      apply: (e) => { e.body.final = true; },
    },
    { name: "a HEAD whose final is 1", fits: is("HEAD"), apply: (e) => { e.body.final = 1; } },
  ];
}

/** Changes to records with nothing signed again. A change is chosen first, then a record it fits. */
async function recordChanges(world, exports, notes, only) {
  const { v, people } = world;
  const ledgers = [...exports.values()].filter((one) => Array.isArray(one.records) && one.records.length > 0);
  const places = ledgers.flatMap((exported) => exported.records.map((record, index) => ({ exported, index, record })));
  const header = (text) => base64url(encoder.encode(text));
  const signedWith = async (record, headerText) => {
    const who = people.byId.get(record.entry?.actor?.id) ?? people.stranger;
    const head = header(headerText);
    const key = await crypto.subtle.importKey("jwk", { ...who.privateJwk }, "Ed25519", false, ["sign"]);
    const input = encoder.encode(`${head}.${base64url(encoder.encode(canonical(record.entry)))}`);
    return `${head}..${base64url(new Uint8Array(await crypto.subtle.sign("Ed25519", key, input)))}`;
  };
  const respell = (text) => text.slice(0, -1) + ALPHABET[ALPHABET.indexOf(text.slice(-1)) ^ 1];
  const flip = (hex) => { const at = v.int(hex.length); return hex.slice(0, at) + HEX[(HEX.indexOf(hex[at]) + 1) % 16] + hex.slice(at + 1); };
  const isRecord = (p) => typeof p.record === "object" && p.record !== null && !Array.isArray(p.record);
  const hasEntry = (p) => isRecord(p) && typeof p.record.entry === "object" && p.record.entry !== null;
  const signed = (p) => hasEntry(p) && typeof p.record.entry.actor?.kid === "string" && typeof p.record.sig === "string";
  const copies = (p) => (isRecord(p) && Array.isArray(p.record.content?.cited) ? p.record.content.cited.filter((copy) => typeof copy === "object" && copy !== null) : []);
  const values = (p) => (isRecord(p) && typeof p.record.content?.values === "object" && p.record.content.values !== null ? p.record.content.values : undefined);
  const carriedElsewhere = (p) =>
    hasEntry(p) &&
    ledgers.some((other) => other !== p.exported && other.records.some((record) => Array.isArray(record?.content?.cited) && record.content.cited.some((copy) => copy?.hash === p.record.hash)));
  const grantAt = (p) =>
    hasEntry(p) && p.record.entry.kind === "ACTION" && typeof p.record.entry.intent?.grantRef === "string"
      ? p.exported.records.findIndex((record, i) => i < p.index && record?.hash === p.record.entry.intent.grantRef)
      : -1;
  const always = () => true;

  const changes = [
    { name: "hash changed", fits: (p) => isRecord(p) && typeof p.record.hash === "string", apply: (p) => { p.record.hash = flip(p.record.hash); } },
    { name: "hash malformed", fits: isRecord, apply: (p) => { p.record.hash = v.pick([String(p.record.hash).toUpperCase(), String(p.record.hash).slice(1), 12, null]); } },
    { name: "sig spelled a second way", fits: (p) => isRecord(p) && typeof p.record.sig === "string" && p.record.sig.length > 0, apply: (p) => { p.record.sig = respell(p.record.sig); } },
    {
      name: "sig malformed",
      fits: (p) => isRecord(p) && typeof p.record.sig === "string",
      apply: (p) => { const sig = p.record.sig; p.record.sig = v.pick([`${sig}=`, sig.replace("..", "."), sig.replace("..", ".e30."), `${sig}.`, "", "..", 5, sig.slice(0, -4)]); },
    },
    { name: "sig under the older algorithm name", fits: signed, apply: async (p) => { p.record.sig = await signedWith(p.record, canonical({ alg: "EdDSA", kid: p.record.entry.actor.kid })); } },
    {
      // Signed with the right key over the header as written: only the header's spelling is wrong (§6).
      name: "sig with a header spelled another way",
      fits: signed,
      apply: async (p) => {
        const k = JSON.stringify(p.record.entry.actor.kid);
        p.record.sig = await signedWith(p.record, v.pick([
          `{"kid":${k},"alg":"Ed25519"}`, `{ "alg": "Ed25519",\n "kid": ${k} }`, `{"alg":"Ed25519","kid":${k}}\n`,
          `{"alg":"Ed25519","kid":${k},"typ":"JWT"}`, `{"alg":"none","alg":"Ed25519","kid":${k}}`, `{"alg":"Ed25519","alg":"none","kid":${k}}`,
          `{"alg":"Ed25519","kid":${k},"n":1${"0".repeat(4999)}}`, `{"alg":"Ed25519","kid":${k},"n":1e400}`,
          `{"alg":"Ed25519","kid":${k},"n":${"[".repeat(200)}${"]".repeat(200)}}`, `{"alg":"Ed25519","kid":${k},"n":${"[".repeat(2000)}${"]".repeat(2000)}}`,
          `{"alg":"Ed25519","kid":${k},"n":NaN}`, `{"alg":"Ed25519","kid":${k},"n":"\\ud800"}`, `{"alg":"Ed2551\\u0039","kid":${k}}`,
          `\ufeff{"alg":"Ed25519","kid":${k}}`, `{"alg":"Ed25519","kid":${k},"crit":["x"]}`, `{"alg":"Ed25519","kid":${k},"b64":false}`,
          `{"alg":"none","kid":${k}}`, `{"alg":"ES256","kid":${k}}`, '{"alg":"Ed25519"}', '{"alg":"Ed25519","kid":"other"}', '["Ed25519"]', "nonsense", "",
        ]));
      },
    },
    {
      // Signed by nobody: under a key of small order, this one signature fits every entry (§7).
      name: "sig that fits any entry, and the signer's key swapped for a point of small order",
      fits: signed,
      apply: (p) => {
        const kid = p.record.entry.actor.kid;
        p.record.sig = `${header(canonical({ alg: "Ed25519", kid }))}..${base64url(Uint8Array.from(Buffer.from(`01${"00".repeat(63)}`, "hex")))}`;
        world.weak.set(kid, v.pick(SMALL_ORDER));
      },
    },
    { name: "sig taken from another record", fits: isRecord, apply: (p) => { p.record.sig = v.pick(places).record?.sig; } },
    { name: "a carried value changed", fits: (p) => Object.keys(values(p) ?? {}).length > 0, apply: (p) => { values(p)[v.pick(Object.keys(values(p)))] = v.value(2); } },
    {
      name: "a carried value added",
      fits: isRecord,
      apply: (p) => {
        p.record.content = { ...(p.record.content ?? {}), values: { ...(values(p) ?? {}) } };
        const value = v.value(2);
        v.set(p.record.content.values, v.pick([digest(value), digest(value), randomDigest(v), "abc", "__proto__", "constructor"]), value);
      },
    },
    {
      name: "content removed or emptied",
      fits: (p) => isRecord(p) && p.record.content !== undefined,
      apply: (p) => { if (v.int(2)) delete p.record.content; else p.record.content = v.pick([{}, { values: {} }, { values: [] }, { cited: [] }, { cited: {} }, { more: 1 }, [], null]); },
    },
    {
      name: "a carried copy changed",
      fits: (p) => copies(p).length > 0,
      apply: (p) => {
        const copy = v.pick(copies(p));
        const pick = v.int(4);
        if (pick === 0) p.record.content.cited.splice(p.record.content.cited.indexOf(copy), 1);
        else if (pick === 1) copy.entry = { ...copy.entry, timestamp: "2020-01-01T00:00:00.000Z" };
        else if (pick === 2) copy.sig = respell(String(copy.sig));
        else copy.content = { values: {} };
      },
    },
    { name: "a carried copy's hash changed", fits: (p) => copies(p).some((copy) => typeof copy.hash === "string"), apply: (p) => { const copy = v.pick(copies(p).filter((one) => typeof one.hash === "string")); copy.hash = flip(copy.hash); } },
    { name: "a copy of an unrelated record added", fits: isRecord, apply: (p) => { const other = v.pick(places).record; if (other?.entry) p.record.content = { ...(p.record.content ?? {}), cited: [...(copies(p) ?? []), bare(other)] }; } },
    { name: "an unknown record member added", fits: isRecord, apply: (p) => { v.set(p.record, v.pick(["status", "approval", "__proto__", "extra"]), v.value(1)); } },
    { name: "a record member removed", fits: isRecord, apply: (p) => { delete p.record[v.pick(["entry", "hash", "sig"])]; } },
    { name: "a record that is not a record", fits: always, apply: (p) => { p.exported.records[p.index] = v.pick([null, 7, "record", [], {}]); } },
    { name: "a record dropped", fits: always, apply: (p) => { p.exported.records.splice(p.index, 1); } },
    {
      // §9.2: the copy that proves the record existed is signed by a key the verifier was not given.
      name: "a cited record dropped, and its signer's key withheld",
      fits: carriedElsewhere,
      apply: (p) => { p.exported.records.splice(p.index, 1); world.withheld.add(p.record.entry.actor?.kid); },
    },
    { name: "the tail dropped", fits: always, apply: (p) => { p.exported.records.length = p.index; } },
    { name: "a record given twice", fits: always, apply: (p) => { p.exported.records.splice(p.index, 0, clone(p.record)); } },
    { name: "a record given again at the end of its ledger", fits: hasEntry, apply: (p) => { p.exported.records.push(clone(p.record)); } },
    {
      name: "two records swapped",
      fits: always,
      apply: (p) => { const records = p.exported.records; const other = v.int(records.length); [records[p.index], records[other]] = [records[other], records[p.index]]; },
    },
    {
      name: "the approval an action names moved after the action",
      needs: "approval",
      fits: (p) => grantAt(p) >= 0,
      apply: (p) => { const records = p.exported.records; const [approval] = records.splice(grantAt(p), 1); records.splice(p.index, 0, approval); },
    },
    { name: "a record of some ledger appended", fits: always, apply: (p) => { p.exported.records.push(clone(v.pick(places).record)); } },
    { name: "the protocol changed", fits: (p) => p.index === 0, apply: (p) => { p.exported.protocol = v.pick(["MAP", "map ", "", null, "map/0.2"]); } },
    { name: "the envelope's version changed", fits: (p) => p.index === 0, apply: (p) => { p.exported.version = v.pick(["0.1.0", "0.3.0", "0.2", 0.2, "0.20.1", "0.2.7"]); } },
    { name: "the envelope's ledger id changed", fits: (p) => p.index === 0, apply: (p) => { p.exported.ledger = v.pick([`${p.exported.ledger}!`, "", 4]); } },
    { name: "the envelope's ledger id removed", fits: (p) => p.index === 0, apply: (p) => { delete p.exported.ledger; } },
    { name: "the envelope's records not a list", fits: (p) => p.index === 0, apply: (p) => { p.exported.records = v.pick([{}, null, "none"]); } },
    { name: "a key set inside the envelope", fits: (p) => p.index === 0, apply: (p) => { p.exported.keys = [people.stranger.row]; } },
    { name: "an unknown envelope member", fits: (p) => p.index === 0, apply: (p) => { v.set(p.exported, v.pick(["note", "entries", "__proto__", "status"]), v.value(2)); } },
  ];
  if (only === NAMES) return changes.map((change) => ({ name: change.name, needs: change.needs }));
  if (ledgers.length === 0) return false;
  const pool = only === undefined ? changes : changes.filter((change) => change.name === only);
  for (let tries = only === undefined ? 8 : 1; tries > 0 && pool.length > 0; tries--) {
    const change = v.pick(pool);
    bump(`records: ${change.name}`, "tried");
    const fits = places.filter((place) => {
      try {
        return change.fits(place);
      } catch {
        return false;
      }
    });
    if (fits.length === 0) continue;
    bump(`records: ${change.name}`, "fitted");
    const place = v.pick(fits);
    await change.apply(place);
    notes.push(`records: ${change.name} (${place.exported.ledger} #${place.index})`);
    return true;
  }
  return false;
}

/** Changes to the text of a file, where two JSON readers can part ways. */
function textChanges(v, text, notes, only) {
  const first = (pattern, replacement) => {
    const matches = [...text.matchAll(pattern)];
    if (matches.length === 0) return undefined;
    const match = v.pick(matches);
    const put = typeof replacement === "function" ? replacement(match) : replacement;
    return text.slice(0, match.index) + put + text.slice(match.index + match[0].length);
  };
  const deep = (levels) => "[".repeat(levels) + "]".repeat(levels);
  const changes = [
    ["a sequence spelled as a decimal", () => first(/"sequence":(\d+)/g, (m) => `"sequence":${v.pick([`${m[1]}.0`, `${m[1]}e0`, `${m[1]}E+0`, `${m[1]}0e-1`, `${m[1]}.000`])}`)],
    ["a review range spelled as a decimal", () => first(/"(from|to)":(\d+)/g, (m) => `"${m[1]}":${m[2]}.0`)],
    ["a sequence past the largest exact integer", () => first(/"sequence":\d+/g, `"sequence":${v.pick(["9007199254740993", "1e400", "-0", "0.5", "1e2"])}`)],
    ["a number respelled inside a carried value", () => first(/:(-?\d+)([,}\]])/g, (m) => `:${v.pick([`${m[1]}.0`, `${m[1]}e0`, `${m[1]}E0`])}${m[2]}`)],
    // §12.1 rule 3: N + 1, for N a multiple of 4 between 2^53 and 2^54, is read as N. A reader that kept the digits would hash another number.
    ["an integer no double holds, which is read as the one committed to", () => {
      const candidates = [...text.matchAll(/([:,[])(\d{16,17})(?=[,}\]])/g)].filter((m) => {
        const n = BigInt(m[2]);
        return n > 2n ** 53n && n < 2n ** 54n && n % 4n === 0n;
      });
      if (candidates.length === 0) return undefined;
      const m = v.pick(candidates);
      return text.slice(0, m.index) + m[1] + String(BigInt(m[2]) + 1n) + text.slice(m.index + m[0].length);
    }],
    ["a letter written as an escape", () => first(/"(v|kind|type|as|status|decision|verdict|outcome)":"([A-Za-z0-9])/g, (m) => `"${m[1]}":"\\u${m[2].charCodeAt(0).toString(16).padStart(4, "0")}`)],
    ["a member name written with an escape", () => first(/"kind":/g, '"k\\u0069nd":')],
    ["a member given twice, the same", () => first(/"kind":"([A-Z]+)"/g, (m) => `"kind":"${m[1]}","kind":"${m[1]}"`)],
    ["a member given twice, differently", () => first(/"kind":"([A-Z]+)"/g, (m) => v.pick([`"kind":"HEAD","kind":"${m[1]}"`, `"kind":"${m[1]}","kind":"HEAD"`]))],
    ["a hash given twice", () => first(/"hash":"([0-9a-f]{64})"/g, (m) => v.pick([`"hash":"${"0".repeat(64)}","hash":"${m[1]}"`, `"hash":"${m[1]}","hash":"${"0".repeat(64)}"`]))],
    ["a __proto__ member in a body", () => first(/"body":\{/g, '"body":{"__proto__":{"x":1},')],
    ["a __proto__ member in a record", () => first(/\{"entry":/g, '{"__proto__":{"entry":1},"entry":')],
    ["a __proto__ member among the carried values", () => first(/"values":\{/g, '"values":{"__proto__":{"x":1},')],
    ["a lone surrogate in a string", () => first(/"(tool|goal|reason|note|id)":"/g, (m) => `"${m[1]}":"\\ud800`)],
    ["a lone surrogate in a member name", () => first(/"body":\{/g, `"ext":{"${v.pick(["\\udc00", "\\ud800x", "a\\udfff"])}":1},"body":{`)],
    ["a surrogate pair written as two escapes", () => first(/"(goal|reason|note)":"/g, (m) => `"${m[1]}":"\\ud83d\\ude00`)],
    ["a number that is not finite", () => first(/"sequence":\d+/g, '"sequence":1e999')],
    ["a carried value nested past the limit", () => first(/"values":\{"([0-9a-f]{64})":/g, (m) => `"values":{"${m[1]}":${deep(v.pick([63, 64, 65, 66, 200]))},"${"1".repeat(64)}":`)],
    ["ext nested past the limit", () => first(/"body":\{/g, `"ext":{"deep":${deep(v.pick([61, 62, 63, 64, 120]))}},"body":{`)],
    // The file is depth 1, records 2, a record 3, content 4, values 5: n arrays here make the file n + 5 deep. 123 is the deepest §12.1 reads.
    ["a file nested to what a reader takes", () => first(/"values":\{"([0-9a-f]{64})":/g, (m) => `"values":{"${m[1]}":${deep(v.pick([123, 123, 124, 124, 2000]))},"${"1".repeat(64)}":`)],
    ["an integer of thousands of digits", () => first(/"sequence":\d+/g, `"sequence":1${"0".repeat(v.pick([308, 309, 4400]))}`)],
    ["an envelope member nobody reads", () => first(/\{"protocol"/g, `{"note":${v.pick(['"x"', "1e400", `1${"0".repeat(5000)}`, '"\\ud800"', deep(100)])},"protocol"`)],
    ["white space", () => text.replace(/,"hash"/g, ' ,\n\t"hash"')],
    ["NaN", () => first(/"sequence":\d+/g, '"sequence":NaN')],
    ["Infinity", () => first(/"sequence":\d+/g, '"sequence":-Infinity')],
    ["a byte order mark", () => `\ufeff${text}`],
    ["a trailing comma", () => first(/\}\]\}$/g, "},]}")],
    ["cut short", () => text.slice(0, Math.max(1, v.int(text.length)))],
    ["a control character in a string", () => first(/"(reason|goal|note)":"/g, (m) => `"${m[1]}":"\u0001`)],
    ["a leading zero", () => first(/"sequence":(\d+)/g, (m) => `"sequence":0${m[1]}`)],
    ["single quotes", () => first(/"v":"0\.2"/g, "'v':'0.2'")],
    ["a comment", () => first(/\{"protocol"/g, '{/* c */"protocol"')],
  ];
  if (only === NAMES) return changes.map(([note]) => note);
  const pool = only === undefined ? changes : changes.filter(([note]) => note === only);
  if (pool.length === 0) return text;
  const [note, change] = v.pick(pool);
  const changed = change();
  if (changed === undefined) return text;
  notes.push(`text: ${note}`);
  return changed;
}

/** Changes to what the verifier is handed. */
function supplyChanges(world, texts, keys, notes, only) {
  const { v, people } = world;
  const rows = keys.keys;
  const row = () => v.pick(rows);
  const respell = (text) => text.slice(0, -1) + ALPHABET[ALPHABET.indexOf(text.slice(-1)) ^ 1];
  const changes = [
    ["a ledger left out", () => { if (texts.length < 2) return false; texts.splice(v.int(texts.length), 1); }],
    ["a ledger given twice", () => { texts.push(v.pick(texts)); }],
    ["the ledgers in another order", () => { texts.reverse(); }],
    ["a key left out", () => { rows.splice(v.int(rows.length), 1); }],
    ["no keys", () => { rows.length = 0; }],
    ["two keys bound to each other's actor", () => { const [a, b] = [row(), row()]; [a.actor, b.actor] = [b.actor, a.actor]; }],
    ["a key bound to another type of actor", () => { const one = row(); one.actor = { ...one.actor, type: v.pick(["agent", "human", "service"].filter((type) => type !== one.actor.type)) }; }],
    ["a key row given twice", () => { rows.push(clone(row())); }],
    ["one kid with two keys", () => { const one = clone(row()); one.jwk.x = people.stranger.row.jwk.x; rows.push(one); }],
    ["the stranger vouched for", () => { rows.push(people.stranger.row); }],
    ["a key that is not a key", () => { const one = row(); one.jwk = { ...one.jwk, x: v.pick([respell(one.jwk.x), `${one.jwk.x}=`, one.jwk.x.slice(2), "AAAA", "", "*".repeat(43)]) }; }],
    ["a malformed key row", () => { const one = row(); const pick = v.int(5); if (pick === 0) delete one.jwk; else if (pick === 1) one.jwk = { ...one.jwk, crv: "P-256" }; else if (pick === 2) one.kid = ""; else if (pick === 3) one.actor = { id: one.actor.id }; else rows.push("row"); }],
    ["key rows with members MAP does not use", () => { const one = row(); one.extra = 1; one.jwk = { ...one.jwk, use: "sig", alg: "EdDSA" }; }],
  ];
  if (only === NAMES) return changes.map(([note]) => note);
  const pool = only === undefined ? changes : changes.filter(([note]) => note === only);
  if (pool.length === 0) return false;
  const [note, change] = v.pick(pool);
  if (change() === false) return false;
  notes.push(`supply: ${note}`);
  return true;
}

// ─── One case ───────────────────────────────────────────────────────────────

async function makeCase(seed, people, focus) {
  const values = makeValues(seed);
  const v = values;
  const notes = [];
  const fault = focus?.family === "fault" ? focus.name : undefined;
  const world = await workstream(values, people, notes, fault, focus?.needs);
  const exports = new Map([...world.ledgers.values()].map((ledger) => [ledger.id, clone(ledger.export())]));
  // Written by the book and left alone; or left alone except for what the
  // verifier is handed (a ledger or a key withheld); or changed in every way.
  const untouched = notes.length === 0 && v.int(2) === 0;
  const clean = untouched && v.int(3) !== 0;
  const withheld = untouched && !clean;
  // The kind of damage this case takes in turn, if any. Half the time it is the only damage, so nothing hides it.
  let focused = fault !== undefined && notes.includes(`fault: ${fault}`);
  const alone = focus !== undefined && v.int(2) === 0;

  if (!untouched) {
    // 2. another history: a change first, then a place it fits
    const changes = entryChanges(world, exports);
    const place = async (change) => {
      bump(`rewrite: ${change.name}`, "tried");
      const fits = world.log.filter((at) => {
        const record = exports.get(at.ledger).records[at.index];
        if (!record?.entry) return false;
        try {
          return change.fits(record.entry, { ...at, record });
        } catch {
          return false;
        }
      });
      if (fits.length === 0) return false;
      bump(`rewrite: ${change.name}`, "fitted");
      const at = v.pick(fits);
      const record = exports.get(at.ledger).records[at.index];
      const probe = clone(record.entry);
      try {
        change.apply(probe, { ...at, record });
      } catch {
        bump(`rewrite: ${change.name}`, "threw");
        return false;
      }
      const everywhere = change.everywhere ?? v.int(2) === 0;
      // The change drew from the random stream, so the rewrite applies a copy of what the probe became.
      await rewrite(world, exports, at, (entry) => {
        for (const key of Object.keys(entry)) delete entry[key];
        for (const key of Object.keys(probe)) v.set(entry, key, probe[key]);
      }, everywhere);
      notes.push(`rewrite ${everywhere ? "everywhere" : "one ledger"}: ${change.name} (${at.ledger} #${at.index})`);
      return true;
    };
    if (focus?.family === "rewrite" && world.log.length > 0) {
      const change = changes.find((one) => one.name === focus.name);
      if (change !== undefined) focused = await place(change);
    }
    for (let rounds = alone ? 0 : v.int(3); rounds > 0 && world.log.length > 0; rounds--) {
      for (let tries = 8; tries > 0; tries--) if (await place(v.pick(changes))) break;
    }
    // 3. records changed, nothing signed again
    if (focus?.family === "records") {
      try {
        focused = await recordChanges(world, exports, notes, focus.name);
      } catch (error) {
        notes.push(`records: change failed (${String(error.message).slice(0, 60)})`);
      }
    }
    for (let rounds = !alone && v.int(3) === 0 ? 1 + v.int(2) : 0; rounds > 0; rounds--) {
      try {
        await recordChanges(world, exports, notes);
      } catch (error) {
        notes.push(`records: change failed (${String(error.message).slice(0, 60)})`);
      }
    }
  }

  let texts = [...exports.values()].map((exported) => JSON.stringify(exported));
  const keys = { keys: clone([...people.humans, ...people.agents, people.service].map((one) => one.row)) };
  for (const row of keys.keys) {
    if (world.weak.has(row.kid)) row.jwk.x = base64url(Uint8Array.from(Buffer.from(world.weak.get(row.kid), "hex")));
  }
  keys.keys = keys.keys.filter((row) => !world.withheld.has(row.kid));
  if (withheld) {
    const changes = [
      () => { if (texts.length < 2) return; texts.splice(v.int(texts.length), 1); return "a ledger left out"; },
      () => { keys.keys.splice(v.int(keys.keys.length), 1); return "a key left out"; },
      () => { keys.keys = keys.keys.filter((row) => row.actor.type !== "human"); return "the people's keys left out"; },
      () => { keys.keys.length = 0; return "no keys"; },
      () => { texts.reverse(); return "the ledgers in another order"; },
    ];
    for (let rounds = 1 + v.int(2); rounds > 0; rounds--) {
      const note = v.pick(changes)();
      if (note !== undefined) notes.push(`withheld: ${note}`);
    }
  } else if (!clean) {
    // 4. the text of a file
    if (focus?.family === "text") {
      const at = v.int(texts.length);
      const was = texts[at];
      texts[at] = textChanges(v, texts[at], notes, focus.name);
      focused = texts[at] !== was;
    } else if (!alone && v.int(2) === 0) {
      const at = v.int(texts.length);
      texts[at] = textChanges(v, texts[at], notes);
    }
    // 5. what the verifier is handed
    if (focus?.family === "supply") focused = supplyChanges(world, texts, keys, notes, focus.name);
    else if (!alone && v.int(4) === 0) supplyChanges(world, texts, keys, notes);
  }
  return { seed, clean, withheld, notes, ledgers: texts, keys, focused, tried: focus !== undefined && !untouched };
}

// ─── Verifying, and saying what was found in one form ───────────────────────

const where = (finding) => `${finding.check}@${finding.ledger}#${finding.sequence ?? "-"}`;
const sorted = (rows) => rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).sort();

/** A verifier's answer, with every list in one order, so that two can be compared. */
function summary(answer) {
  if (answer.unreadable !== undefined || answer.threw !== undefined) return answer;
  return {
    result: answer.result,
    ledgers: sorted(answer.ledgers.map((one) => [one.ledger, one.result, one.records, one.closed, sorted(one.failures.map(where)), sorted(one.unchecked.map(where))])),
    failures: sorted(answer.failures.map(where)),
    unchecked: sorted(answer.unchecked.map(where)),
    roots: sorted(answer.roots.map((one) => [one.ledger, one.sequence, one.hash, one.signer, one.to])),
    handoffs: sorted(answer.handoffs.map((one) => [one.ledger, one.sequence, one.hash, one.from, one.to, one.state])),
    unreviewed: sorted(answer.unreviewed.map((one) => [one.ledger, one.sequence, one.hash, one.tool])),
    untasked: sorted(answer.untasked.map((one) => [one.ledger, one.sequence, one.hash, one.tool, one.signer])),
    notSupplied: sorted(answer.notSupplied),
    signers: sorted(answer.signers.map((one) => [one.kid, one.id, one.type, one.trusted])),
  };
}

async function verifyHere(one) {
  let ledgers;
  try {
    ledgers = one.ledgers.map((text) => readJson(text));
  } catch {
    return { unreadable: true };
  }
  try {
    return await verifyWorkstream(ledgers, one.keys);
  } catch (error) {
    // The one thing a verifier may refuse outright is a key set it cannot read.
    return { threw: /key set/.test(String(error.message)) ? "key set" : `${error.name}: ${error.message}` };
  }
}

function python(interpreter, file) {
  const run = spawnSync(interpreter, [PYTHON_HALF, file], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (run.error) throw new Error(`could not start ${interpreter}: ${run.error.message}`);
  if (run.status !== 0) throw new Error(`python/scripts/differential_v2.py failed (exit ${run.status}):\n${run.stderr || run.stdout}`);
  return run.stdout.trim().split("\n").map((line) => JSON.parse(line));
}

// ─── Run ────────────────────────────────────────────────────────────────────

const seed = process.env.SEED ? Number(process.env.SEED) : (Date.now() ^ (process.pid << 12)) >>> 0;
const count = Number(process.env.CASES ?? 300);
if (!Number.isInteger(seed) || !Number.isInteger(count) || count < 1) {
  console.error("SEED and CASES must be integers.");
  process.exit(2);
}
const interpreter = process.env.PYTHON ?? "python3";
const directory = mkdtempSync(join(tmpdir(), "map-differential-v2-"));
const file = join(directory, "cases.jsonl");

console.log(`MAP v0.2 cross-language differential: seed ${seed}, ${count} cases`);
const people = await cast();
// Damage drawn at random reaches a rare kind by luck: a kind picked one time in
// a hundred, then one time in six, comes up a few times in a thousand cases.
// So every case that is damaged also takes the next kind on a list of every
// named kind, and a kind that finds no place in a case waits for the next one.
const kinds = await (async () => {
  const notes = [];
  const sample = await workstream(makeValues(seed), people, notes);
  const exports = new Map([...sample.ledgers.values()].map((ledger) => [ledger.id, clone(ledger.export())]));
  return [
    ...FAULTS.map((name) => ({ family: "fault", name })),
    ...entryChanges(sample, exports).map((change) => ({ family: "rewrite", name: change.name, needs: change.needs })),
    ...(await recordChanges(sample, exports, notes, NAMES)).map(({ name, needs }) => ({ family: "records", name, needs })),
    ...textChanges(sample.v, "", notes, NAMES).map((name) => ({ family: "text", name })),
    ...supplyChanges(sample, [], { keys: [] }, notes, NAMES).map((name) => ({ family: "supply", name })),
  ];
})();
const PATIENCE = 24; // damaged cases a kind may wait for a place, before its turn passes
const applied = new Map(kinds.map((kind) => [`${kind.family}: ${kind.name}`, 0]));
const cases = [];
let turn = 0;
let waited = 0;
for (let n = 0; n < count; n++) {
  const focus = kinds[turn % kinds.length];
  const one = await makeCase((seed + n * 7919) >>> 0, people, focus);
  cases.push(one);
  if (one.focused) applied.set(`${focus.family}: ${focus.name}`, applied.get(`${focus.family}: ${focus.name}`) + 1);
  if (one.focused || (one.tried && ++waited >= PATIENCE)) {
    turn++;
    waited = 0;
  }
}
writeFileSync(file, cases.map((one) => JSON.stringify({ ledgers: one.ledgers, keys: one.keys })).join("\n") + "\n");

const problems = [];
const tally = { verified: 0, broken: 0, inconclusive: 0, unreadable: 0, "key set refused": 0 };
const seen = Object.fromEntries(CHECKS.map((check) => [check, 0]));
const skipped = Object.fromEntries(CHECKS.map((check) => [check, 0]));
let records = 0;
let theirs;
try {
  theirs = python(interpreter, file);
  if (theirs.length !== cases.length) throw new Error(`Python answered ${theirs.length} of ${cases.length} cases`);
} catch (error) {
  problems.push(error.message);
}

if (theirs !== undefined) {
  for (const [n, one] of cases.entries()) {
    const mine = await verifyHere(one);
    const [a, b] = [summary(mine), summary(theirs[n])];
    const label = `case ${n} (seed ${one.seed}${one.notes.length ? `; ${one.notes.join("; ")}` : "; clean"})`;
    for (const [who, answer] of [["TypeScript", a], ["Python", b]]) {
      if (answer.threw !== undefined && answer.threw !== "key set") problems.push(`${label}: ${who} threw ${answer.threw}`);
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      const differs = Object.keys({ ...a, ...b }).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
      const show = (answer, key) => JSON.stringify(answer[key] ?? null).slice(0, 400);
      problems.push(`${label}: the two verifiers disagree on ${differs.join(", ")}\n${differs.slice(0, 3).map((key) => `      ${key}\n        TypeScript ${show(a, key)}\n        Python     ${show(b, key)}`).join("\n")}`);
    } else if (one.clean && a.result !== "verified") {
      problems.push(`${label}: a workstream written by the book is ${a.result ?? "not readable"}: ${JSON.stringify(a.failures ?? a).slice(0, 300)}`);
    } else if (one.withheld && a.result !== "verified" && a.result !== "inconclusive") {
      // Withholding a ledger or a key takes checks away. It never makes a sound workstream broken.
      problems.push(`${label}: a workstream written by the book, with something withheld, is ${a.result ?? "not readable"}: ${JSON.stringify(a.failures ?? a).slice(0, 300)}`);
    }
    if (a.unreadable) tally.unreadable++;
    else if (a.threw) tally["key set refused"]++;
    else {
      tally[a.result]++;
      records += mine.ledgers.reduce((sum, ledger) => sum + ledger.records, 0);
      for (const finding of mine.failures) seen[finding.check]++;
      for (const finding of mine.unchecked) skipped[finding.check]++;
    }
  }
}

const cleanCount = cases.filter((one) => one.clean).length;
const withheldCount = cases.filter((one) => one.withheld).length;
console.log(`  ${cases.length} cases (${cleanCount} written by the book, ${withheldCount} more with a ledger or a key withheld), ${records} records read by each verifier`);
console.log(`  results: ${Object.entries(tally).map(([name, n]) => `${name} ${n}`).join(", ")}`);
console.log(`  failures by check: ${CHECKS.map((check) => `${check} ${seen[check]}`).join(", ")}`);
console.log(`  not checked, by check: ${CHECKS.filter((check) => skipped[check] > 0).map((check) => `${check} ${skipped[check]}`).join(", ")}`);
// The checks that can be left unrun, per the specification: each has to come up, or the test is not reaching it.
const CAN_BE_SKIPPED = ["chain", "signature", "content", "cited-entry", "scope", "approval"];
const silent = [
  ...CHECKS.filter((check) => seen[check] === 0).map((check) => `a failure of ${check}`),
  ...CAN_BE_SKIPPED.filter((check) => skipped[check] === 0).map((check) => `${check} left unchecked`),
];
if (silent.length > 0 && count >= 300) problems.push(`no case reached ${silent.join(", ")}: the test is not exercising ${silent.length === 1 ? "it" : "them"}`);
const unapplied = [...applied.entries()].filter(([, n]) => n === 0).map(([name]) => name);
const fewest = Math.min(...applied.values());
console.log(`  ${kinds.length} kinds of damage, each the focus of a case in turn: applied ${fewest === Infinity ? 0 : fewest} to ${Math.max(...applied.values())} times each${unapplied.length ? `; never: ${unapplied.join("; ")}` : ""}`);
if (unapplied.length > 0 && count >= 1000) problems.push(`no case took ${unapplied.join("; ")}: ${unapplied.length === 1 ? "it finds" : "they find"} no place in the workstreams written`);

// TALLY=1: how often each kind of damage was applied, to see which ones a run of this size reaches.
if (process.env.TALLY) {
  const applied = new Map();
  for (const one of cases) {
    for (const note of one.notes) {
      if (note.startsWith("refused")) {
        const what = note.replace(/\): .*$/, ")");
        applied.set(what, (applied.get(what) ?? 0) + 1);
        continue;
      }
      // A note ends in its place, "(ledger #n)", and a ledger id can hold parentheses of its own.
      const name = note.replace(/ \((?:[^()]|\([^()]*\))*#-?\d+\)$/, "").replace(/^rewrite (everywhere|one ledger): /, "rewrite: ");
      applied.set(name, (applied.get(name) ?? 0) + 1);
    }
  }
  console.log(`  damage applied (${applied.size} kinds):`);
  for (const [name, n] of [...applied.entries()].sort((x, y) => x[1] - y[1])) console.log(`    ${String(n).padStart(5)}  ${name}`);
  const sizes = new Map();
  for (const one of cases) sizes.set(one.ledgers.length, (sizes.get(one.ledgers.length) ?? 0) + 1);
  console.log(`  ledgers per case: ${[...sizes.entries()].sort((x, y) => x[0] - y[0]).map(([n, k]) => `${n}: ${k}`).join(", ")}`);
  console.log("  tried, found a place, threw:");
  for (const [name, row] of [...TRIED.entries()].sort((x, y) => x[1].fitted - y[1].fitted)) {
    console.log(`    ${String(row.tried).padStart(5)} ${String(row.fitted).padStart(5)} ${String(row.threw).padStart(5)}  ${name}`);
  }
}

if (problems.length > 0) {
  console.error(`\nFAILED: ${problems.length} problem${problems.length === 1 ? "" : "s"}\n${problems.slice(0, 12).map((line) => `  ${line}`).join("\n")}`);
  console.error(`\nThe cases are kept in ${file}`);
  console.error(`Replay: SEED=${seed} CASES=${count} npm run test:differential-v2`);
  process.exit(1);
}
rmSync(directory, { recursive: true, force: true });
console.log("PASS: the two verifiers said the same about every case");
