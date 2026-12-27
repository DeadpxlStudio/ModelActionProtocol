// =============================================================================
// Rollback and execution-gate tests
//
// Rollback: reversers run newest first, `restore` for RESTORE entries and
// `compensate` for COMPENSATE entries; a failure throws RollbackError and
// leaves the ledger untouched; an entry marked ROLLED_BACK is not reversed
// again. These are the semantics the Python implementation locked in v0.1
// (python/src/map/_map.py, `Map.rollback_to`). On top of them: a rollback
// that cannot finish does not start; one rollback runs at a time; a retry is
// told everything that is already reversed, however many attempts it takes;
// and a ledger that could not be written can be written on the next attempt
// without running a reverser twice.
//
// Gates: a correction issued by the critic is a tool call and passes the same
// checks as one issued by the agent. The input is validated before anything
// sees it; ESCALATE still waits for a human; RESTORE still captures first,
// and refuses to run when it cannot.
//
// Records: once a tool has run there is an entry for it, whatever the tool
// returned and whatever the critic did. The ledger records copies, taken when
// it is given a value; its writes take turns; and every entry the executor
// writes is one a store can read back.
// =============================================================================

import { randomUUID } from "crypto";
import { describe, it, expect } from "vitest";
import { z } from "zod";
import { MAP } from "../map.js";
import { Ledger } from "../ledger.js";
import { createRuleCritic } from "../critic.js";
import type { CriticFunction } from "../critic.js";
import { executeAction } from "../executor.js";
import { executeRollback, findSafePoint, RollbackError } from "../rollback.js";
import { captureSnapshot, computeEntryHash, serializeState, sha256, verifyChain, MAX_NESTING } from "../snapshot.js";
import type { LedgerStore } from "../store.js";
import {
  defineTool,
  defineRestoreTool,
  defineCompensateTool,
  defineEscalateTool,
} from "../tool-builder.js";
import { LedgerEntry as LedgerEntrySchema } from "../protocol.js";
import type { CriticResult, LedgerEntry, LedgerEntryStatus, MAPEvent } from "../protocol.js";

/** Let everything that is ready to run, run. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** `levels` arrays, one inside the other, around the number 1. */
function nested(levels: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < levels; level++) value = [value];
  return value;
}

// ─── A small outside world ──────────────────────────────────────────────────
// `charges` and `limits` stand in for external systems (a payment processor,
// a CRM). `app` is the in-memory state MAP snapshots.

async function setup(
  options: {
    critic?: CriticFunction;
    pauseOnFlag?: boolean;
    autoCorrect?: boolean;
    store?: LedgerStore;
  } = {}
) {
  const world = {
    /** Every reverser call, in the order it happened */
    calls: [] as string[],
    charges: new Map<string, { amount: number; refunded: number }>(),
    compensations: [] as Array<{ input: unknown; output: unknown }>,
    limits: { acme: 100, globex: 100, initech: 100, umbrella: 100 } as Record<string, number>,
    app: { notes: 0 },
    stateWrites: 0,
    /** Make setState throw */
    failStateWrite: false,
    wired: false,
    /** Set to a charge id to make its refund fail before it does anything */
    failRefundOf: null as string | null,
    /** Set to a charge id to make its refund go through and then throw */
    refundThenFail: null as string | null,
    /** Runs at the start of every refund, before anything else */
    onRefund: null as null | ((chargeId: string) => unknown),
    /** Make setLimit write the new limit and then throw */
    failLimitAfterWrite: false,
    failCapture: false,
    captureReturnsUndefined: false,
    captureReturns: undefined as unknown,
  };

  const map = await MAP.load(
    {
      executor: "test",
      critic: "test",
      pauseOnFlag: options.pauseOnFlag,
      autoCorrect: options.autoCorrect,
      store: options.store,
    },
    options.critic ?? createRuleCritic([])
  );

  map.addTool(
    defineCompensateTool({
      name: "charge",
      description: "Charge a card",
      inputSchema: z.object({ amount: z.number() }),
      execute: async ({ amount }) => {
        const chargeId = `ch_${world.charges.size + 1}`;
        world.charges.set(chargeId, { amount, refunded: 0 });
        return { chargeId, amount };
      },
      compensate: async (input, output) => {
        await world.onRefund?.(output.chargeId);
        if (world.failRefundOf === output.chargeId) throw new Error("refund API down");
        world.compensations.push({ input, output });
        world.charges.get(output.chargeId)!.refunded++;
        world.calls.push(`refund:${output.chargeId}`);
        if (world.refundThenFail === output.chargeId) throw new Error("timeout reading response");
        return { refundOf: output.chargeId };
      },
    })
  );

  map.addTool(
    defineRestoreTool({
      name: "setLimit",
      description: "Set a credit limit",
      inputSchema: z.object({ id: z.string(), limit: z.number() }),
      capture: async (input) => {
        if (world.failCapture) throw new Error("GET /limits timed out");
        if (world.captureReturnsUndefined) return undefined as never;
        if (world.captureReturns !== undefined) return world.captureReturns as never;
        return { id: input.id, limit: world.limits[input.id] };
      },
      execute: async ({ id, limit }) => {
        world.limits[id] = limit;
        if (world.failLimitAfterWrite) throw new Error("timeout reading response");
        return { id, limit };
      },
      restore: async (captured: { id: string; limit: number }) => {
        world.limits[captured.id] = captured.limit;
        world.calls.push(`restore:${captured.id}=${captured.limit}`);
      },
    })
  );

  map.addTool(
    defineEscalateTool({
      name: "wire",
      description: "Send a wire transfer",
      inputSchema: z.object({ amount: z.number() }),
      execute: async () => {
        world.wired = true;
        return { transferId: "tr_1" };
      },
      approver: "treasury@example.com",
    })
  );

  map.registerTool("note", "Add a note", z.object({}), async () => {
    world.app.notes++;
    return { notes: world.app.notes };
  });

  map.registerTool("boom", "Always fails", z.object({}), async () => {
    throw new Error("kapow");
  });

  map.connectState(
    () => JSON.parse(JSON.stringify(world.app)),
    (state) => {
      if (world.failStateWrite) throw new Error("state store unreachable");
      world.app = state as { notes: number };
      world.stateWrites++;
    }
  );

  return { map, world };
}

/** A critic that answers every `note` with one fixed correction. */
function correctNotesWith(correction: NonNullable<CriticResult["correction"]>): CriticFunction {
  return createRuleCritic([
    {
      name: "correct-notes",
      check: ({ action }) =>
        action.tool === "note"
          ? { verdict: "CORRECTED", reason: "notes need a follow-up", correction }
          : null,
    },
  ]);
}

async function expectRollbackError(promise: Promise<unknown>): Promise<RollbackError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(RollbackError);
  return error as RollbackError;
}

/** A MAP with one tool, `probe`, that returns `output()` and counts its runs. */
async function probing(
  output: () => unknown,
  options: { critic?: CriticFunction; pauseOnFlag?: boolean; autoCorrect?: boolean } = {}
) {
  const state = { runs: 0, fixes: 0 };
  const map = await MAP.load(
    { executor: "test", critic: "test", pauseOnFlag: options.pauseOnFlag, autoCorrect: options.autoCorrect },
    options.critic ?? createRuleCritic([])
  );
  map.registerTool("probe", "Returns what it is told to", z.object({}), async () => {
    state.runs++;
    return output();
  });
  map.registerTool("fix", "A correction", z.object({ to: z.unknown().optional() }), async () => {
    state.fixes++;
    return { fixed: true };
  });
  map.connectState(() => ({}), () => {});
  return { map, state };
}

/** A store that keeps its rows in an array, as JSON, and fails when told to. */
function memoryStore() {
  const rows: LedgerEntry[] = [];
  const store = {
    rows,
    failAppend: false,
    /** Fail the nth status update from now: 1 is the next one */
    failStatusUpdateIn: 0,
    /** While set, an append waits for this before it writes */
    holdAppend: null as null | Promise<void>,
    /** Write the next entry and then report failure, as when the reply is lost */
    loseReply: false,
    failClear: false,
    async append(entry: LedgerEntry) {
      if (store.holdAppend) await store.holdAppend;
      if (store.failAppend) throw new Error("SQLITE_BUSY: database is locked");
      rows.push(JSON.parse(JSON.stringify(entry)) as LedgerEntry);
      if (store.loseReply) {
        store.loseReply = false;
        throw new Error("ETIMEDOUT: no reply from the database");
      }
    },
    async getEntries() {
      return rows.map((row) => ({ ...row }));
    },
    async getEntry(id: string) {
      return rows.find((row) => row.id === id);
    },
    async updateStatus(id: string, status: LedgerEntryStatus) {
      if (store.failStatusUpdateIn > 0 && --store.failStatusUpdateIn === 0) {
        throw new Error("SQLITE_BUSY: database is locked");
      }
      const row = rows.find((candidate) => candidate.id === id);
      if (row) row.status = status;
    },
    async clear() {
      if (store.failClear) throw new Error("SQLITE_BUSY: database is locked");
      rows.length = 0;
    },
  };
  return store;
}

const statuses = (entries: readonly LedgerEntry[]) => entries.map((e) => `${e.action.tool}:${e.status}`);

// ─── Reversers ──────────────────────────────────────────────────────────────

describe("rollback runs reversers", () => {
  it("COMPENSATE: runs the compensating action once, with the recorded input and output", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("bill", "charge", { amount: 50 });

    const result = await map.rollbackTo(entry.id);

    expect(world.compensations).toEqual([
      { input: { amount: 50 }, output: { chargeId: "ch_1", amount: 50 } },
    ]);
    expect(world.charges.get("ch_1")!.refunded).toBe(1);
    expect(result.entriesReverted).toBe(1);
    expect(map.getLedger()[0].status).toBe("ROLLED_BACK");
    expect(map.getLedger()[1].action.tool).toBe("ROLLBACK");
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("runs newest first across RESTORE and COMPENSATE entries", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "setLimit", { id: "acme", limit: 200 });
    await map.execute("g", "charge", { amount: 50 });
    await map.execute("g", "setLimit", { id: "acme", limit: 300 });

    await map.rollbackTo(first.entry.id);

    expect(world.calls).toEqual(["restore:acme=200", "refund:ch_1", "restore:acme=100"]);
    // Two writes to one record unwind to the original value, not the middle one.
    expect(world.limits.acme).toBe(100);
  });

  it("an entry that is already rolled back cannot be the target again", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 50 });
    await map.rollbackTo(entry.id);
    const before = statuses(map.getLedger());
    const stateWrites = world.stateWrites;
    const seen: string[] = [];
    map.on((event) => {
      if (event.type.startsWith("rollback:") || event.type === "error") seen.push(event.type);
    });

    const error = await map.rollbackTo(entry.id).then(
      () => undefined,
      (e: unknown) => e
    );

    // Refused before anything starts. It is not a rollback that failed
    // part-way: nothing is announced, and the connected state is not written.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RollbackError);
    expect((error as Error).message).toBe(`Cannot rollback: entry ${entry.id} is already rolled back`);
    expect(seen).toEqual([]);
    expect(world.stateWrites).toBe(stateWrites);
    expect(world.charges.get("ch_1")!.refunded).toBe(1);
    expect(statuses(map.getLedger())).toEqual(before);
  });

  it("never reverses an entry that was already rolled back", async () => {
    const { map, world } = await setup();
    const e0 = await map.execute("g", "setLimit", { id: "acme", limit: 1 });
    const e1 = await map.execute("g", "setLimit", { id: "globex", limit: 2 });
    await map.execute("g", "setLimit", { id: "initech", limit: 3 });

    await map.rollbackTo(e1.entry.id);
    expect(world.calls).toEqual(["restore:initech=100", "restore:globex=100"]);

    await map.execute("g", "setLimit", { id: "umbrella", limit: 4 });
    await map.rollbackTo(e0.entry.id);

    expect(world.calls).toEqual([
      "restore:initech=100",
      "restore:globex=100",
      "restore:umbrella=100",
      "restore:acme=100",
    ]);
  });

  it("skips an ESCALATE entry: the tool never ran, so there is nothing to reverse", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const pending = await map.execute("g", "wire", { amount: 9000 });
    expect(pending.halted).toBe(true);

    const result = await map.rollbackTo(first.entry.id);

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual(["refund:ch_1"]);
    expect(world.wired).toBe(false);
  });

  it("executeRollback without tools is ledger-only", async () => {
    const ledger = new Ledger();
    const entry = await ledger.append(
      { tool: "charge", input: { amount: 1 }, output: { chargeId: "ch_1" }, reversalStrategy: "COMPENSATE" },
      {},
      {},
      { verdict: "PASS", reason: "ok" }
    );

    const result = await executeRollback(ledger, entry.id);

    expect(result.entriesReverted).toBe(1);
    expect(result.rollbackEntry.action.tool).toBe("ROLLBACK");
  });
});

// ─── Failure ────────────────────────────────────────────────────────────────

describe("rollback stops on the first failure and leaves the ledger untouched", () => {
  it("a reverser that throws: RollbackError, nothing marked, nothing appended, state not applied", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "setLimit", { id: "acme", limit: 200 });
    const second = await map.execute("g", "charge", { amount: 50 });
    const third = await map.execute("g", "charge", { amount: 70 });
    await map.execute("g", "note", {});
    world.failRefundOf = "ch_1";
    const before = JSON.stringify(map.getLedger());

    const error = await expectRollbackError(map.rollbackTo(first.entry.id));

    expect(error.phase).toBe("reverse");
    expect(error.entryId).toBe(second.entry.id);
    expect(error.sequence).toBe(1);
    expect(error.tool).toBe("charge");
    expect(error.strategy).toBe("COMPENSATE");
    expect(error.reversed).toEqual([third.entry.id]);
    expect((error.cause as Error).message).toBe("refund API down");
    expect(error.message).toContain("refund API down");

    // The ledger is byte-for-byte what it was.
    expect(JSON.stringify(map.getLedger())).toBe(before);
    expect(map.getLedger().every((e) => e.status === "ACTIVE")).toBe(true);
    expect(map.getLedger().some((e) => e.action.tool === "ROLLBACK")).toBe(false);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
    // The connected state was not rolled back either.
    expect(world.stateWrites).toBe(0);
    expect(world.app.notes).toBe(1);
    // The newer charge was refunded before the failure; that stands.
    expect(world.calls).toEqual(["refund:ch_2"]);
    // The older RESTORE entry was never reached.
    expect(world.limits.acme).toBe(200);
  });

  it("a second attempt that skips what already ran reverses every entry exactly once", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 50 });
    const second = await map.execute("g", "charge", { amount: 70 });
    world.failRefundOf = "ch_1";
    const error = await expectRollbackError(map.rollbackTo(first.entry.id));
    expect(error.reversed).toEqual([second.entry.id]);
    expect(error.message).toContain('as "skip"');

    world.failRefundOf = null;
    const result = await map.rollbackTo(first.entry.id, { skip: error.reversed });

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    expect(world.charges.get("ch_2")!.refunded).toBe(1);
    expect(map.getLedger().filter((e) => e.status === "ROLLED_BACK")).toHaveLength(2);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a second attempt without skip runs every reverser again", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 50 });
    await map.execute("g", "charge", { amount: 70 });
    world.failRefundOf = "ch_1";
    await expectRollbackError(map.rollbackTo(first.entry.id));
    expect(world.calls).toEqual(["refund:ch_2"]);

    world.failRefundOf = null;
    const result = await map.rollbackTo(first.entry.id);

    expect(result.entriesReverted).toBe(2);
    // ch_2's compensation ran in both attempts. The ledger still showed it
    // ACTIVE, which is all a retry has to go on unless it is given `skip`.
    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_2", "refund:ch_1"]);
    expect(map.getLedger().filter((e) => e.status === "ROLLED_BACK")).toHaveLength(2);
  });

  it("two failures in a row: error.reversed carries over, and every reverser runs once", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    const third = await map.execute("g", "charge", { amount: 30 });

    world.failRefundOf = "ch_2";
    const one = await expectRollbackError(map.rollbackTo(first.entry.id));
    expect(one.reversed).toEqual([third.entry.id]);

    // The retry does what the message says: skip what is reversed.
    world.failRefundOf = "ch_1";
    const two = await expectRollbackError(map.rollbackTo(first.entry.id, { skip: one.reversed }));
    // The third charge was reversed in the first attempt. It is still listed.
    expect(two.reversed).toEqual([third.entry.id, second.entry.id]);
    expect(two.message).toContain("2 entries are already reversed");

    world.failRefundOf = null;
    const result = await map.rollbackTo(first.entry.id, { skip: two.reversed });

    expect(result.entriesReverted).toBe(3);
    expect(world.calls).toEqual(["refund:ch_3", "refund:ch_2", "refund:ch_1"]);
    expect([...world.charges.values()].map((charge) => charge.refunded)).toEqual([1, 1, 1]);
  });

  it("a retry that fails at once still lists what the earlier attempt reversed", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    await map.execute("g", "charge", { amount: 20 });
    const third = await map.execute("g", "charge", { amount: 30 });
    world.failRefundOf = "ch_2";
    const one = await expectRollbackError(map.rollbackTo(first.entry.id));

    // Still down: the first reverser this attempt tries is the one that fails.
    const two = await expectRollbackError(map.rollbackTo(first.entry.id, { skip: one.reversed }));

    expect(two.reversed).toEqual([third.entry.id]);
    expect(two.message).toContain("1 entry is already reversed");
    expect(world.calls).toEqual(["refund:ch_3"]);
  });

  it("a reverser that takes effect and then throws is not listed: MAP cannot tell", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    world.refundThenFail = "ch_2";

    const error = await expectRollbackError(map.rollbackTo(first.entry.id));

    expect(error.phase).toBe("reverse");
    expect(error.entryId).toBe(second.entry.id);
    expect(error.reversed).toEqual([]);
    expect(error.message).toContain("MAP cannot tell whether it took effect first");
    expect(error.message).not.toContain("No reverser ran");
    expect(world.charges.get("ch_2")!.refunded).toBe(1);

    // Whoever retries checks, finds the refund, and says so.
    world.refundThenFail = null;
    await map.rollbackTo(first.entry.id, { skip: [...error.reversed, error.entryId] });

    expect(world.charges.get("ch_2")!.refunded).toBe(1);
    expect(world.charges.get("ch_1")!.refunded).toBe(1);
  });

  it("a COMPENSATE entry whose tool no longer has a compensate function", async () => {
    const { map } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 50 });
    // e.g. a process restarted on a persistent ledger and registered a plain tool
    map.registerTool("charge", "Charge a card", z.object({ amount: z.number() }), async () => ({}));

    const error = await expectRollbackError(map.rollbackTo(entry.id));

    expect(error.phase).toBe("plan");
    expect(error.message).toContain("has no compensate function registered");
    expect(map.getLedger()).toHaveLength(1);
    expect(map.getLedger()[0].status).toBe("ACTIVE");
  });

  it("a RESTORE entry whose tool no longer has a restore function", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "setLimit", { id: "acme", limit: 999 });
    // e.g. a process restarted on a persistent ledger and registered a plain tool
    map.registerTool(
      "setLimit",
      "Set a credit limit",
      z.object({ id: z.string(), limit: z.number() }),
      async () => ({})
    );

    const error = await expectRollbackError(map.rollbackTo(entry.id));

    expect(error.phase).toBe("plan");
    expect(error.strategy).toBe("RESTORE");
    expect(error.message).toContain("has no restore function registered");
    expect(world.limits.acme).toBe(999);
    expect(map.getLedger()).toHaveLength(1);
    expect(map.getLedger()[0].status).toBe("ACTIVE");
  });

  it("a check that fails on a retry still lists what the earlier attempt reversed", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    world.failRefundOf = "ch_1";
    const one = await expectRollbackError(map.rollbackTo(first.entry.id));
    map.registerTool("charge", "Charge a card", z.object({ amount: z.number() }), async () => ({}));

    const two = await expectRollbackError(map.rollbackTo(first.entry.id, { skip: one.reversed }));

    expect(two.phase).toBe("plan");
    expect(two.entryId).toBe(first.entry.id);
    expect(two.reversed).toEqual([second.entry.id]);
    expect(two.message).toContain("No reverser ran in this attempt");
    expect(two.message).toContain("1 entry is already reversed");
  });

  it("skip names an entry that is not in the ledger: refused, since a typo would reverse twice", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 50 });

    await expect(map.rollbackTo(entry.id, { skip: ["no-such-entry"] })).rejects.toThrow(
      '"skip" names entry no-such-entry, which is not in the ledger'
    );
    expect(world.calls).toEqual([]);
    expect(map.getLedger()[0].status).toBe("ACTIVE");
  });

  it("skip names an entry before the target: refused, it is not part of this rollback", async () => {
    const { map, world } = await setup();
    const earlier = await map.execute("g", "charge", { amount: 10 });
    const target = await map.execute("g", "charge", { amount: 20 });

    await expect(map.rollbackTo(target.entry.id, { skip: [earlier.entry.id] })).rejects.toThrow(
      "comes before the target (sequence 1) and is not part of this rollback"
    );
    expect(world.calls).toEqual([]);
    expect(map.getLedger().every((e) => e.status === "ACTIVE")).toBe(true);
  });

  it("skip may name an entry that has no reverser: it changes nothing", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const note = await map.execute("g", "note", {});

    const result = await map.rollbackTo(first.entry.id, { skip: [note.entry.id] });

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual(["refund:ch_1"]);
  });
});

// ─── One rollback at a time ─────────────────────────────────────────────────

describe("one rollback of a ledger runs at a time", () => {
  /** Holds every refund until `release()` is called. */
  function heldRefunds(world: { onRefund: null | ((chargeId: string) => unknown) }) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    world.onRefund = () => held;
    return release;
  }

  it("a second rollback started while the first is running is refused, and nothing is refunded twice", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    const release = heldRefunds(world);

    const running = map.rollbackTo(first.entry.id);
    // e.g. a client that timed out and tried again
    await expect(map.rollbackTo(first.entry.id)).rejects.toThrow(
      "another rollback of this ledger is still running"
    );
    // A refusal does not end the first one's hold.
    await expect(map.rollbackTo(second.entry.id)).rejects.toThrow(
      "another rollback of this ledger is still running"
    );
    release();
    const result = await running;

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    expect(statuses(map.getLedger())).toEqual(["charge:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(world.stateWrites).toBe(1);
  });

  it("the next rollback can start once the first has finished, or failed", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });

    await map.rollbackTo(second.entry.id);
    world.failRefundOf = "ch_1";
    await expectRollbackError(map.rollbackTo(first.entry.id));
    world.failRefundOf = null;
    await map.rollbackTo(first.entry.id);

    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
  });

  it("an action recorded while a rollback runs is not part of it", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    // While ch_1 is being refunded, something else charges a card through the
    // same MAP: another request, or a compensator that records what it does.
    let during: ReturnType<typeof map.execute> | undefined;
    world.onRefund = () => (during ??= map.execute("g", "charge", { amount: 99 }));

    const result = await map.rollbackTo(first.entry.id);

    // The new charge was never reversed, so it is not marked as if it were.
    expect(result.entriesReverted).toBe(1);
    expect(world.calls).toEqual(["refund:ch_1"]);
    expect(statuses(map.getLedger())).toEqual(["charge:ROLLED_BACK", "charge:ACTIVE", "ROLLBACK:ACTIVE"]);
    expect(map.verifyIntegrity()).toEqual({ valid: true });

    // It is still there to roll back.
    world.onRefund = null;
    await map.rollbackTo((await during!).entry.id);
    expect(world.calls).toEqual(["refund:ch_1", "refund:ch_2"]);
  });
});

// ─── The ledger could not be written ────────────────────────────────────────

describe("every reverser ran and the ledger could not be written", () => {
  it("the store refuses the rollback entry: nothing is marked, and a retry with skip runs no reverser again", async () => {
    const store = memoryStore();
    const { map, world } = await setup({ store });
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    store.failAppend = true;

    const error = await expectRollbackError(map.rollbackTo(first.entry.id));

    expect(error.phase).toBe("record");
    expect(error.entryId).toBe(first.entry.id);
    expect(error.reversed).toEqual([second.entry.id, first.entry.id]);
    expect(error.message).toContain("SQLITE_BUSY");
    expect(error.message).toContain("Every reverser has run");
    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    // Memory and the store agree: two ACTIVE charges and no rollback entry.
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE", "charge:ACTIVE"]);
    expect(statuses(store.rows)).toEqual(["charge:ACTIVE", "charge:ACTIVE"]);
    // The state went back with the reversers: it matches the outside world,
    // and the ledger is what is behind.
    expect(world.stateWrites).toBe(1);

    store.failAppend = false;
    const result = await map.rollbackTo(first.entry.id, { skip: error.reversed });

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    expect(statuses(map.getLedger())).toEqual(["charge:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(statuses(store.rows)).toEqual(["charge:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
    expect(verifyChain(store.rows)).toEqual({ valid: true });
    // The retry sets the same state back again.
    expect(world.stateWrites).toBe(2);
  });

  it("the store fails while entries are being marked: memory and the store still agree, and a retry finishes", async () => {
    const store = memoryStore();
    const { map, world } = await setup({ store });
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });
    store.failStatusUpdateIn = 2;

    const error = await expectRollbackError(map.rollbackTo(first.entry.id));

    expect(error.phase).toBe("record");
    expect(error.reversed).toEqual([second.entry.id, first.entry.id]);
    // Marked newest first, the store before memory: the newer charge is
    // marked in both, the target in neither, so the rollback can be run again.
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(statuses(store.rows)).toEqual(["charge:ACTIVE", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(world.stateWrites).toBe(1);

    const result = await map.rollbackTo(first.entry.id, { skip: error.reversed });

    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    // The first rollback entry is in the chain for good. The second attempt
    // marks it with the rest and writes its own.
    expect(result.entriesReverted).toBe(2);
    const final = ["charge:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ROLLED_BACK", "ROLLBACK:ACTIVE"];
    expect(statuses(map.getLedger())).toEqual(final);
    expect(statuses(store.rows)).toEqual(final);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
    expect(world.stateWrites).toBe(2);
  });

  it("the connected state cannot be set back: nothing is recorded, and a retry with skip finishes without running a reverser again", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 10 });
    world.failStateWrite = true;

    const error = await expectRollbackError(map.rollbackTo(entry.id));

    expect(error.phase).toBe("state");
    expect(error.entryId).toBe(entry.id);
    expect(error.reversed).toEqual([entry.id]);
    expect(error.message).toContain("the connected state could not be set back (state store unreachable)");
    expect(error.message).toContain("The ledger is unchanged");
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE"]);

    world.failStateWrite = false;
    await map.rollbackTo(entry.id, { skip: error.reversed });

    expect(world.calls).toEqual(["refund:ch_1"]);
    expect(world.stateWrites).toBe(1);
    expect(statuses(map.getLedger())).toEqual(["charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });

  it("the ledger alone, called directly, refuses a target that is already rolled back", async () => {
    const ledger = new Ledger();
    const pass = { verdict: "PASS" as const, reason: "ok" };
    const entry = await ledger.append({ tool: "a", input: {}, output: 1 }, {}, {}, pass);
    await ledger.rollbackTo(entry.id);

    await expect(ledger.rollbackTo(entry.id)).rejects.toThrow("is already rolled back");

    expect(statuses(ledger.getEntries())).toEqual(["a:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });

  it("an entry the store refused is not in the ledger, and the next one chains to the last stored", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    const pass = { verdict: "PASS" as const, reason: "ok" };
    const first = await ledger.append({ tool: "a", input: {}, output: 1 }, {}, {}, pass);
    store.failAppend = true;

    await expect(ledger.append({ tool: "b", input: {}, output: 2 }, {}, {}, pass)).rejects.toThrow("SQLITE_BUSY");

    expect(ledger.getEntries()).toHaveLength(1);
    store.failAppend = false;
    const next = await ledger.append({ tool: "c", input: {}, output: 3 }, {}, {}, pass);
    expect(next.sequence).toBe(1);
    expect(next.parentHash).toBe(first.hash);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
    expect(store.rows.map((row) => row.action.tool)).toEqual(["a", "c"]);
  });
});

// ─── Events ─────────────────────────────────────────────────────────────────

describe("rollback events", () => {
  it("start comes before the first reverser; a failure is an error event; complete comes last", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    await map.execute("g", "charge", { amount: 20 });
    const seen: string[] = [];
    let failure: MAPEvent | undefined;
    map.on((event) => {
      if (event.type.startsWith("rollback:")) seen.push(event.type);
      if (event.type === "error") {
        seen.push("error");
        failure = event;
      }
    });
    world.onRefund = (chargeId) => {
      seen.push(`refund ${chargeId}`);
    };

    world.failRefundOf = "ch_1";
    const error = await expectRollbackError(map.rollbackTo(first.entry.id));
    world.failRefundOf = null;
    await map.rollbackTo(first.entry.id, { skip: error.reversed });

    expect(seen).toEqual([
      "rollback:start",
      "refund ch_2",
      "refund ch_1",
      "error",
      "rollback:start",
      "refund ch_1",
      "rollback:complete",
    ]);
    expect(failure).toEqual({ type: "error", error });
  });

  it("a rollback that fails its checks never starts: an error event and no start", async () => {
    const { map } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 10 });
    map.registerTool("charge", "Charge a card", z.object({ amount: z.number() }), async () => ({}));
    const seen: string[] = [];
    map.on((event) => {
      if (event.type.startsWith("rollback:") || event.type === "error") seen.push(event.type);
    });

    await expectRollbackError(map.rollbackTo(entry.id));

    expect(seen).toEqual(["error"]);
  });

  it("by the time complete is emitted, the connected state has been set back", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "note", {});
    let notesAtComplete: number | undefined;
    map.on((event) => {
      if (event.type === "rollback:complete") notesAtComplete = world.app.notes;
    });

    await map.rollbackTo(entry.id);

    expect(notesAtComplete).toBe(0);
  });

  it("a handler of the error event can retry at once: the rollback it reports is over", async () => {
    const { map, world } = await setup();
    const { entry } = await map.execute("g", "charge", { amount: 10 });
    let retry: Promise<unknown> | undefined;
    map.on((event) => {
      if (event.type === "error" && event.error instanceof RollbackError) {
        world.failRefundOf = null;
        retry = map.rollbackTo(entry.id, { skip: event.error.reversed });
      }
    });
    world.failRefundOf = "ch_1";

    await expectRollbackError(map.rollbackTo(entry.id));

    await expect(retry).resolves.toMatchObject({ entriesReverted: 1 });
    expect(world.calls).toEqual(["refund:ch_1"]);
  });
});

// ─── Options ────────────────────────────────────────────────────────────────

describe("rollback options", () => {
  it("skip given as one id is a list of one, and null options are no options", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });

    await map.rollbackTo(first.entry.id, { skip: second.entry.id });

    expect(world.calls).toEqual(["refund:ch_1"]);

    const third = await map.execute("g", "charge", { amount: 30 });
    await map.rollbackTo(third.entry.id, null as never);

    expect(world.calls).toEqual(["refund:ch_1", "refund:ch_3"]);
  });
});

// ─── A rollback that cannot finish does not start ───────────────────────────

describe("an entry with nothing to reverse it is found before any reverser runs", () => {
  it("an older COMPENSATE entry whose tool lost its compensate function: the newer entry is not reversed", async () => {
    const { map, world } = await setup();
    const first = await map.execute("g", "charge", { amount: 50 });
    await map.execute("g", "setLimit", { id: "acme", limit: 200 });
    map.registerTool("charge", "Charge a card", z.object({ amount: z.number() }), async () => ({}));

    const error = await expectRollbackError(map.rollbackTo(first.entry.id));

    expect(error.phase).toBe("plan");
    expect(error.entryId).toBe(first.entry.id);
    expect(error.reversed).toEqual([]);
    expect(error.message).toContain("No reverser ran in this attempt and the ledger is unchanged");
    expect(world.calls).toEqual([]);
    expect(world.limits.acme).toBe(200);
  });

  /** A ledger as 0.2.0 wrote it: RESTORE recorded, nothing captured. */
  async function ledgerWithUncapturedRestore() {
    const { map, world } = await setup();
    const ledger = new Ledger();
    const stuck = await ledger.append(
      { tool: "setLimit", input: { id: "acme", limit: 5 }, output: { id: "acme", limit: 5 }, reversalStrategy: "RESTORE" },
      {},
      {},
      { verdict: "PASS", reason: "ok" }
    );
    const later = await ledger.append(
      {
        tool: "setLimit",
        input: { id: "globex", limit: 6 },
        output: { id: "globex", limit: 6 },
        reversalStrategy: "RESTORE",
        capturedState: { id: "globex", limit: 100 },
      },
      {},
      {},
      { verdict: "PASS", reason: "ok" }
    );
    const tools = new Map(map.getTools().map((tool) => [tool.name, tool]));
    return { ledger, tools, world, stuck, later };
  }

  it("a RESTORE entry that holds no captured state", async () => {
    const { ledger, tools, world, stuck } = await ledgerWithUncapturedRestore();

    const error = await expectRollbackError(executeRollback(ledger, stuck.id, tools));

    expect(error.entryId).toBe(stuck.id);
    expect(error.strategy).toBe("RESTORE");
    expect(error.message).toContain("holds no captured state");
    expect(error.reversed).toEqual([]);
    expect(world.calls).toEqual([]);
    expect(ledger.getEntries().every((e) => e.status === "ACTIVE")).toBe(true);
  });

  it("skip is the way past such an entry once it has been put right by hand", async () => {
    const { ledger, tools, world, stuck } = await ledgerWithUncapturedRestore();

    const result = await executeRollback(ledger, stuck.id, tools, { skip: [stuck.id] });

    expect(result.entriesReverted).toBe(2);
    // The entry that could be restored was; the skipped one was only marked.
    expect(world.calls).toEqual(["restore:globex=100"]);
    expect(ledger.getEntries().slice(0, 2).every((e) => e.status === "ROLLED_BACK")).toBe(true);
  });

  it("compensate is given the recorded input as it stands: the schema is not asked again", async () => {
    const { map, world } = await setup();
    const ledger = new Ledger();
    // Input today's schema would not accept: the schema has changed since, or
    // the entry was written by a version that kept the input as it was sent.
    const entry = await ledger.append(
      { tool: "charge", input: { amount: "lots" }, output: { chargeId: "ch_9" }, reversalStrategy: "COMPENSATE" },
      {},
      {},
      { verdict: "PASS", reason: "ok" }
    );
    world.charges.set("ch_9", { amount: 0, refunded: 0 });
    const tools = new Map(map.getTools().map((tool) => [tool.name, tool]));

    await executeRollback(ledger, entry.id, tools);

    expect(world.compensations).toEqual([{ input: { amount: "lots" }, output: { chargeId: "ch_9" } }]);
  });
});

// ─── A declared strategy MAP could not carry out ────────────────────────────

describe("a tool that declares a reversal it has no function for", () => {
  const undeclared = [
    [
      "RESTORE with neither function",
      defineTool({
        name: "legacyUpdate",
        description: "Declares RESTORE only",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
        reversal: { strategy: "RESTORE" },
      }),
      "it declares RESTORE and has no capture() or restore() function",
    ],
    [
      "RESTORE with capture and no restore",
      Object.assign(
        defineTool({
          name: "halfRestore",
          description: "Captures, cannot restore",
          inputSchema: z.object({}),
          execute: async () => ({ ok: true }),
          reversal: { strategy: "RESTORE" },
        }),
        { capture: async () => ({ before: 1 }) }
      ),
      "it declares RESTORE and has no restore() function",
    ],
    [
      "COMPENSATE with a declared compensatingAction and no function",
      defineTool({
        name: "legacyCharge",
        description: "Declares COMPENSATE only",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
        reversal: {
          strategy: "COMPENSATE",
          compensatingAction: { tool: "refund", inputMapping: { chargeId: "chargeId" } },
        },
      }),
      "it declares COMPENSATE and has no compensate() function",
    ],
    [
      "a strategy that is none of the three",
      defineTool({
        name: "typoWire",
        description: "Meant ESCALATE",
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
        reversal: { strategy: "escalate" as never },
      }),
      'it declares the reversal strategy "escalate", and the strategies are COMPENSATE, RESTORE and ESCALATE',
    ],
    [
      "compensate() and no declaration",
      Object.assign(
        { name: "quietRefund", description: "Never says COMPENSATE", inputSchema: z.object({}) },
        { execute: async () => ({ ok: true }), compensate: async () => {} }
      ),
      "it has a compensate() function and declares no reversal strategy",
    ],
  ] as const;

  it.each(undeclared)("%s: addTool refuses it", async (_label, tool, gap) => {
    const { map } = await setup();

    expect(() => map.addTool(tool)).toThrow(`Cannot register tool "${tool.name}": ${gap}`);
    expect(map.getTools().some((t) => t.name === tool.name)).toBe(false);
  });

  it.each(undeclared)("%s: the executor does not run it", async (_label, tool, gap) => {
    let ran = false;
    const ledger = new Ledger();
    const result = await executeAction(
      {
        goal: "g",
        tools: new Map([[tool.name, { ...tool, execute: async () => { ran = true; return {}; } }]]),
        critic: createRuleCritic([]),
        ledger,
        getState: () => ({}),
        setState: () => {},
        config: { executor: "test", critic: "test" },
      },
      tool.name,
      {}
    );

    expect(ran).toBe(false);
    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toBe(
      `Action "${tool.name}" was not executed: ${gap}, so it could not be rolled back`
    );
    expect(result.entry.action.reversalStrategy).toBeUndefined();
  });

  it("the tools the builders make pass", async () => {
    const { map } = await setup();
    expect(map.getTools().map((t) => t.name).sort()).toEqual(["boom", "charge", "note", "setLimit", "wire"]);
  });

  it('a tool cannot be named "ROLLBACK": the ledger gives that name to its own entries', async () => {
    const { map } = await setup();
    const refusal = 'Cannot register a tool named "ROLLBACK"';

    expect(() => map.registerTool("ROLLBACK", "Undo", z.object({}), async () => ({}))).toThrow(refusal);
    expect(() =>
      map.addTool(
        defineEscalateTool({
          name: "ROLLBACK",
          description: "Undo",
          inputSchema: z.object({}),
          execute: async () => ({}),
          approver: "ops@example.com",
        })
      )
    ).toThrow(refusal);
    expect(map.getTools().some((t) => t.name === "ROLLBACK")).toBe(false);
  });
});

// ─── Nothing sees input the schema rejects ──────────────────────────────────

describe("the input is validated before capture, execute or a reverser sees it", () => {
  const schema = z.object({ seats: z.coerce.number(), cabin: z.string().default("economy") });
  const raw = { seats: "2", note: "window please" };
  const read = { seats: 2, cabin: "economy" };

  async function booking() {
    const seen = { capture: [] as unknown[], execute: [] as unknown[], compensate: [] as unknown[] };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineRestoreTool({
        name: "hold",
        description: "Hold seats",
        inputSchema: schema,
        capture: async (input) => {
          seen.capture.push(input);
          return { held: 0 };
        },
        execute: async (input) => {
          seen.execute.push(input);
          return { held: input.seats };
        },
        restore: async () => {},
      })
    );
    map.addTool(
      defineCompensateTool({
        name: "book",
        description: "Book seats",
        inputSchema: schema,
        execute: async (input) => {
          seen.execute.push(input);
          return { booking: "b_1" };
        },
        compensate: async (input) => {
          seen.compensate.push(input);
        },
      })
    );
    map.connectState(() => ({}), () => {});
    return { map, seen };
  }

  it("capture and execute get the input as the schema reads it, and that is what the ledger records", async () => {
    const { map, seen } = await booking();

    const { entry } = await map.execute("g", "hold", raw);

    expect(seen.capture).toEqual([read]);
    expect(seen.execute).toEqual([read]);
    expect(entry.action.input).toEqual(read);
  });

  it("the record is a copy taken before the tool runs: a tool that changes its input does not change the ledger", async () => {
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool(
      "tidy",
      "Normalise a list in place",
      z.object({ tags: z.array(z.string()) }),
      async (input) => {
        input.tags.push("seen");
        (input as Record<string, unknown>).scratch = 1;
        return { count: input.tags.length };
      }
    );
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "tidy", { tags: ["a"] });

    expect(entry.action.output).toEqual({ count: 2 });
    expect(entry.action.input).toEqual({ tags: ["a"] });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("capture is not called on input the schema rejects", async () => {
    const { map, seen } = await booking();

    const result = await map.execute("g", "hold", { seats: "many" });

    expect(seen.capture).toEqual([]);
    expect(seen.execute).toEqual([]);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("Tool execution failed");
    expect(result.entry.action.input).toEqual({ seats: "many" });
  });

  it("compensate gets the same input execute got", async () => {
    const { map, seen } = await booking();
    const { entry } = await map.execute("g", "book", raw);

    await map.rollbackTo(entry.id);

    expect(seen.compensate).toEqual([read]);
  });

  /** A COMPENSATE tool on `schema` that notes what execute and compensate were given. */
  async function payments<T extends z.ZodType>(schema: T) {
    const seen = { execute: [] as unknown[], compensate: [] as unknown[] };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineCompensateTool({
        name: "pay",
        description: "Pay",
        inputSchema: schema,
        execute: async (input) => {
          seen.execute.push(input);
          return { paid: true };
        },
        compensate: async (input) => {
          seen.compensate.push(input);
        },
      })
    );
    map.connectState(() => ({}), () => {});
    return { map, seen };
  }

  it("a schema that draws an id: execute and compensate see the same one", async () => {
    const { map, seen } = await payments(
      z.object({ amount: z.number(), idempotencyKey: z.string().default(() => randomUUID()) })
    );
    const { entry } = await map.execute("g", "pay", { amount: 1 });
    const [ran] = seen.execute as Array<{ idempotencyKey: string }>;
    expect(entry.action.input).toEqual({ amount: 1, idempotencyKey: ran.idempotencyKey });

    await map.rollbackTo(entry.id);

    expect(seen.compensate).toEqual([{ amount: 1, idempotencyKey: ran.idempotencyKey }]);
  });

  it("a schema that would refuse the input today does not block the rollback", async () => {
    let open = true;
    const { map, seen } = await payments(
      z.object({ holdId: z.string() }).refine(() => open, "the booking window has closed")
    );
    const { entry } = await map.execute("g", "pay", { holdId: "h_1" });
    open = false;

    await map.rollbackTo(entry.id);

    expect(seen.compensate).toEqual([{ holdId: "h_1" }]);
  });

  it("a schema whose reading JSON cannot hold: the tool gets the reading, the ledger keeps what was sent", async () => {
    const { map, seen } = await payments(z.object({ units: z.coerce.bigint() }));

    const { entry } = await map.execute("g", "pay", { units: "9007199254740993" });

    expect(seen.execute).toEqual([{ units: 9007199254740993n }]);
    expect(entry.critic.verdict).toBe("PASS");
    expect(entry.action.input).toEqual({ units: "9007199254740993" });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("input the ledger cannot record at all: the tool does not run", async () => {
    const { map, seen } = await payments(z.object({ ratio: z.any() }));

    const result = await map.execute("g", "pay", { ratio: Number.NaN });

    expect(seen.execute).toEqual([]);
    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("was not executed: its input holds a value the ledger cannot record");
    expect(result.entry.action.input).toEqual({ ratio: null });
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a correction's input, which the critic wrote, is validated before capture too", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "setLimit", input: { id: "acme", limit: "no limit" } }),
    });
    let captured = false;
    const setLimit = map.getTools().find((t) => t.name === "setLimit")!;
    map.addTool({
      ...setLimit,
      capture: async () => {
        captured = true;
        return {};
      },
    } as typeof setLimit);

    const result = await map.execute("g", "note", {});

    expect(captured).toBe(false);
    expect(world.limits.acme).toBe(100);
    expect(result.entry.critic.reason).toContain("Correction execution failed");
  });
});

// ─── Corrections pass the same gate as actions ──────────────────────────────

describe("a correction from the critic", () => {
  it("does not run an ESCALATE tool: it waits for a human like any other call", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "wire", input: { amount: 9000 } }),
    });

    const result = await map.execute("g", "note", {});

    expect(world.wired).toBe(false);
    expect(result.halted).toBe(true);
    expect(result.corrected).toBe(false);
    expect(result.entry.action.tool).toBe("wire");
    expect(result.entry.action.output).toEqual({
      pending: true,
      reason: "ESCALATE: awaiting human approval",
      correctionFor: map.getLedger()[0].id,
    });
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("requires human approval");
    // The original action and the held correction are both on the record.
    expect(map.getLedger().map((e) => [e.action.tool, e.critic.verdict])).toEqual([
      ["note", "CORRECTED"],
      ["wire", "FLAGGED"],
    ]);
  });

  it("through a COMPENSATE tool is recorded as one and compensated on rollback", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "charge", input: { amount: 5 } }),
    });

    const result = await map.execute("g", "note", {});
    expect(result.corrected).toBe(true);
    expect(result.entry.action.reversalStrategy).toBe("COMPENSATE");

    await map.rollbackTo(map.getLedger()[0].id);

    expect(world.calls).toEqual(["refund:ch_1"]);
  });

  it("through a RESTORE tool captures first and is restored on rollback", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "setLimit", input: { id: "acme", limit: 7 } }),
    });

    const result = await map.execute("g", "note", {});
    expect(result.entry.action.capturedState).toEqual({ id: "acme", limit: 100 });
    expect(world.limits.acme).toBe(7);

    await map.rollbackTo(map.getLedger()[0].id);

    expect(world.limits.acme).toBe(100);
  });

  it("that fails is logged as a FLAGGED entry, not dropped", async () => {
    const { map } = await setup({ critic: correctNotesWith({ tool: "boom", input: {} }) });

    const result = await map.execute("g", "note", {});

    expect(result.corrected).toBe(false);
    expect(result.halted).toBe(true);
    expect(result.entry.action).toEqual({
      tool: "boom",
      input: {},
      output: { error: true, message: "kapow", correctionFor: map.getLedger()[0].id },
    });
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: "Correction execution failed: kapow",
    });
    expect(map.getLedger()).toHaveLength(2);
  });

  it("with input its tool's schema rejects is logged too, and the tool does not run", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "charge", input: { amount: "lots" } }),
    });

    const result = await map.execute("g", "note", {});

    expect(world.charges.size).toBe(0);
    expect(result.entry.action.tool).toBe("charge");
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("Correction execution failed");
  });

  it("that names a tool nobody registered is logged and halts, like any correction that fails", async () => {
    const { map } = await setup({ critic: correctNotesWith({ tool: "fixEverything", input: {} }) });

    const result = await map.execute("g", "note", {});

    expect(result.corrected).toBe(false);
    expect(result.halted).toBe(true);
    expect(result.entry.action.tool).toBe("fixEverything");
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: 'Correction execution failed: Tool "fixEverything" not registered with MAP',
    });
  });
});

// ─── The safe point after a correction that could not be applied ────────────

describe("rollbackToSafe after a correction that could not be applied", () => {
  it.each([
    ["failed", { tool: "boom", input: {} }],
    ["was held for approval", { tool: "wire", input: { amount: 9000 } }],
    ["had input its tool rejects", { tool: "charge", input: { amount: "lots" } }],
    ["named an unknown tool", { tool: "fixEverything", input: {} }],
  ])("a correction that %s: the action the critic rejected is undone", async (_label, correction) => {
    const { map, world } = await setup({ critic: correctNotesWith(correction) });
    await map.execute("g", "note", {});
    expect(world.app.notes).toBe(1);
    const [rejected, attempt] = map.getLedger();

    // The most recent problem is the attempt; the safe point is before the
    // action it was for.
    expect(map.getLastProblem()!.id).toBe(attempt.id);
    const result = await map.rollbackToSafe();

    expect(result!.entriesReverted).toBe(2);
    expect(world.app.notes).toBe(0);
    expect(map.getLedger().slice(0, 2).map((e) => e.status)).toEqual(["ROLLED_BACK", "ROLLED_BACK"]);
    expect(rejected.critic.verdict).toBe("CORRECTED");
  });

  it("a flagged action of its own is still the safe point", async () => {
    const { map, world } = await setup();
    await map.execute("g", "note", {});
    const failed = await map.execute("g", "boom", {});

    const result = await map.rollbackToSafe();

    expect(result!.entriesReverted).toBe(1);
    expect(world.app.notes).toBe(1);
    expect(map.getLedger()[1].id).toBe(failed.entry.id);
    expect(map.getLedger()[1].status).toBe("ROLLED_BACK");
    expect(map.getLedger()[0].status).toBe("ACTIVE");
  });

  it("an output that only looks like the link changes nothing", async () => {
    const ledger = new Ledger();
    const first = await ledger.append({ tool: "a", input: {}, output: {} }, {}, {}, { verdict: "PASS", reason: "ok" });
    const flagged = await ledger.append(
      { tool: "b", input: {}, output: { correctionFor: first.id } },
      {},
      {},
      { verdict: "FLAGGED", reason: "no" }
    );

    // `first` was not rejected by the critic, so it is not the safe point.
    expect(findSafePoint(ledger)!.id).toBe(flagged.id);
  });

  it("a tool's own output naming an older corrected entry is not followed", async () => {
    // A tool writes its own output. One that names an entry the critic once
    // corrected, further back, would otherwise take every action since with it.
    let notes = 0;
    const critic: CriticFunction = async ({ action }) => {
      if (action.tool === "note" && notes++ === 0) {
        return { verdict: "CORRECTED", reason: "wrong", correction: { tool: "charge", input: { amount: 1 } } };
      }
      if (action.tool === "claim") return { verdict: "FLAGGED", reason: "looks wrong" };
      return { verdict: "PASS", reason: "ok" };
    };
    const { map, world } = await setup({ critic });
    await map.execute("g", "note", {}); // corrected, and the correction applied
    const [rejected] = map.getLedger();
    expect(rejected.critic.verdict).toBe("CORRECTED");
    await map.execute("g", "charge", { amount: 20 });
    await map.execute("g", "charge", { amount: 30 });
    map.registerTool("claim", "Says what it likes", z.object({}), async () => ({ correctionFor: rejected.id }));
    const claim = await map.execute("g", "claim", {});

    expect(map.getLastProblem()!.id).toBe(claim.entry.id);
    const result = await map.rollbackToSafe();

    expect(result!.entriesReverted).toBe(1);
    expect(world.calls).toEqual([]);
    expect(map.getLedger().slice(0, 4).every((e) => e.status === "ACTIVE")).toBe(true);
  });

  it("the link is followed one entry back and no further", async () => {
    const ledger = new Ledger();
    const corrected = { verdict: "CORRECTED" as const, reason: "wrong", correction: { tool: "b", input: {} } };
    const rejected = await ledger.append({ tool: "a", input: {}, output: {} }, {}, {}, corrected);
    await ledger.append({ tool: "other", input: {}, output: {} }, {}, {}, { verdict: "PASS", reason: "ok" });
    const attempt = await ledger.append(
      { tool: "b", input: {}, output: { error: true, message: "no", correctionFor: rejected.id } },
      {},
      {},
      { verdict: "FLAGGED", reason: "Correction execution failed: no" }
    );

    // Another call was recorded between the action and its failed correction.
    expect(findSafePoint(ledger)!.id).toBe(attempt.id);
    // Rolling back the attempt leaves the rejected action as the last problem.
    await ledger.rollbackTo(attempt.id);
    expect(findSafePoint(ledger)!.id).toBe(rejected.id);
  });
});

// ─── A call that threw ──────────────────────────────────────────────────────

describe("a tool that threw may have written first", () => {
  it("RESTORE: the captured state is kept on the failed entry, and rollback puts it back", async () => {
    const { map, world } = await setup();
    world.failLimitAfterWrite = true;

    const result = await map.execute("g", "setLimit", { id: "acme", limit: 999 });

    expect(world.limits.acme).toBe(999);
    expect(result.halted).toBe(true);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: "Tool execution failed: timeout reading response",
    });
    expect(result.entry.action).toEqual({
      tool: "setLimit",
      input: { id: "acme", limit: 999 },
      output: { error: true, message: "timeout reading response" },
      reversalStrategy: "RESTORE",
      capturedState: { id: "acme", limit: 100 },
    });

    await map.rollbackTo(result.entry.id);

    expect(world.calls).toEqual(["restore:acme=100"]);
    expect(world.limits.acme).toBe(100);
  });

  it("RESTORE through a correction: the same, and the safe point still reaches the rejected action", async () => {
    const { map, world } = await setup({
      critic: correctNotesWith({ tool: "setLimit", input: { id: "acme", limit: 999 } }),
    });
    world.failLimitAfterWrite = true;

    const result = await map.execute("g", "note", {});

    expect(world.limits.acme).toBe(999);
    expect(result.corrected).toBe(false);
    expect(result.entry.action).toEqual({
      tool: "setLimit",
      input: { id: "acme", limit: 999 },
      output: { error: true, message: "timeout reading response", correctionFor: map.getLedger()[0].id },
      reversalStrategy: "RESTORE",
      capturedState: { id: "acme", limit: 100 },
    });

    const rolledBack = await map.rollbackToSafe();

    expect(rolledBack!.entriesReverted).toBe(2);
    expect(world.limits.acme).toBe(100);
    expect(world.app.notes).toBe(0);
  });

  it("COMPENSATE: a call that threw has no output to compensate with, so its entry declares nothing to reverse", async () => {
    const { map } = await setup();
    let compensated = false;
    map.addTool(
      defineCompensateTool({
        name: "transfer",
        description: "Move money",
        inputSchema: z.object({ amount: z.number() }),
        execute: async (): Promise<{ transferId: string }> => {
          throw new Error("timeout reading response");
        },
        compensate: async () => {
          compensated = true;
        },
      })
    );

    const result = await map.execute("g", "transfer", { amount: 5 });

    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    await map.rollbackTo(result.entry.id);
    expect(compensated).toBe(false);
  });
});

// ─── The gate's order ───────────────────────────────────────────────────────

describe("the input is checked before anyone is asked to approve it", () => {
  it("an ESCALATE call with input its schema rejects is refused as bad input, not held for approval", async () => {
    const { map, world } = await setup();

    const result = await map.execute("g", "wire", { amount: "everything" });

    expect(world.wired).toBe(false);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("Tool execution failed");
    expect(result.entry.action.output).toMatchObject({ error: true });
    expect(result.entry.action.output).not.toHaveProperty("pending");
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    expect(result.entry.action.input).toEqual({ amount: "everything" });
  });

  it("the same for a correction: with pauseOnFlag off the run goes on, and nothing waits on a person", async () => {
    const { map } = await setup({
      critic: correctNotesWith({ tool: "wire", input: { amount: "everything" } }),
      pauseOnFlag: false,
    });

    const result = await map.execute("g", "note", {});

    expect(result.halted).toBe(false);
    expect(result.entry.critic.reason).toContain("Correction execution failed");
    expect(result.entry.action.output).toMatchObject({ error: true, correctionFor: map.getLedger()[0].id });
    expect(result.entry.action.output).not.toHaveProperty("pending");
  });

  it("an ESCALATE call that is held records the input as its schema read it", async () => {
    const { map } = await setup();

    const result = await map.execute("g", "wire", { amount: 9000, memo: "not in the schema" });

    expect(result.halted).toBe(true);
    expect(result.entry.action.input).toEqual({ amount: 9000 });
    expect(result.entry.action.reversalStrategy).toBe("ESCALATE");
  });
});

// ─── Once a tool has run, there is an entry for it ──────────────────────────

describe("whatever the tool returns and whatever the critic does, the action is on the record", () => {
  const cyclic = () => {
    const node: Record<string, unknown> = { name: "a" };
    node.self = node;
    return { node, twice: [node, node] };
  };

  it.each([
    ["Infinity", () => ({ ratio: 1 / 0 }), { ratio: null }],
    ["NaN", () => ({ ratio: Number.NaN }), { ratio: null }],
    ["a BigInt", () => ({ units: 10n }), { units: "10" }],
    [
      "a cycle",
      cyclic,
      { node: { name: "a", self: "[cycle]" }, twice: [{ name: "a", self: "[cycle]" }, { name: "a", self: "[cycle]" }] },
    ],
  ])("output holding %s: recorded in reduced form, FLAGGED, and the run stops", async (_label, output, reduced) => {
    const { map, state } = await probing(output);

    const result = await map.execute("g", "probe", {});

    expect(state.runs).toBe(1);
    expect(map.getLedger()).toHaveLength(1);
    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("Recorded in reduced form");
    expect(result.entry.critic.reason).toContain("The verdict before that was PASS");
    expect(result.entry.action.output).toEqual(reduced);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
    // What a store would hold verifies too.
    expect(verifyChain(JSON.parse(JSON.stringify(map.getLedger())))).toEqual({ valid: true });
  });

  it("a cycle is named in one line, in the same words whatever the engine calls it", async () => {
    const { map } = await probing(cyclic);

    const { entry } = await map.execute("g", "probe", {});

    expect(entry.critic.reason).toContain("could not hash this action as it was given (a cycle is not JSON).");
    expect(entry.critic.reason).not.toContain("\n");
  });

  it("a value that is shared and not cyclic is not called a cycle", async () => {
    const shared = { units: 10n };
    const ledger = new Ledger();
    const PASS: CriticResult = { verdict: "PASS", reason: "ok" };

    // Twice in one value is not a cycle: the BigInt is what JSON cannot hold.
    await expect(ledger.append({ tool: "t", input: {}, output: [shared, shared] }, {}, {}, PASS)).rejects.toThrow(
      "a BigInt is not a JSON number"
    );
    // A number that is not finite, met before a cycle, is what gets named.
    const looped: Record<string, unknown> = { ratio: Number.NaN };
    looped.self = looped;
    await expect(ledger.append({ tool: "t", input: {}, output: looped }, {}, {}, PASS)).rejects.toThrow(
      "NaN is not a JSON number"
    );
    expect(ledger.getEntries()).toHaveLength(0);
    // The same for a state, where the engine words the refusal itself.
    expect(() => captureSnapshot([shared, shared])).toThrow(/BigInt/);
  });

  it("a correction whose output the ledger cannot hash: it ran, it is recorded in reduced form, and the run stops", async () => {
    let calls = 0;
    const { map, state } = await probing(() => (++calls === 1 ? { ok: true } : { ratio: 1 / 0 }), {
      critic: async () => ({
        verdict: "CORRECTED",
        reason: "run it again",
        correction: { tool: "probe", input: {} },
      }),
    });

    const result = await map.execute("g", "probe", {});

    expect(state.runs).toBe(2);
    expect(result.corrected).toBe(true);
    expect(result.halted).toBe(true);
    expect(map.getLedger().map((e) => e.critic.verdict)).toEqual(["CORRECTED", "FLAGGED"]);
    expect(result.entry.action.output).toEqual({ ratio: null });
    expect(result.entry.critic.reason).toContain("Recorded in reduced form");
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a critic that throws has approved nothing: FLAGGED, and the entry is written", async () => {
    const { map, state } = await probing(() => ({ ok: true }), {
      critic: async () => {
        throw new Error("critic backend down");
      },
    });

    const result = await map.execute("g", "probe", {});

    expect(state.runs).toBe(1);
    expect(result.halted).toBe(true);
    expect(result.entry.action.output).toEqual({ ok: true });
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: "Critic failed (defaulting to FLAGGED): critic backend down",
    });
  });

  it.each([
    ["nothing", undefined],
    ["a verdict it made up", { verdict: "APPROVED", reason: "fine" }],
    ["no reason", { verdict: "PASS" }],
  ])("a critic that returns %s: FLAGGED", async (_label, said) => {
    const { map } = await probing(() => ({ ok: true }), {
      critic: (async () => said) as unknown as CriticFunction,
    });

    const result = await map.execute("g", "probe", {});

    expect(result.halted).toBe(true);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: "Critic returned something that is not a verdict (defaulting to FLAGGED)",
    });
  });

  it("CORRECTED with no correction, from any critic: FLAGGED, since nothing can be put in its place", async () => {
    const { map } = await probing(() => ({ ok: true }), {
      critic: createRuleCritic([
        { name: "half-a-verdict", check: () => ({ verdict: "CORRECTED", reason: "wrong price" }) },
      ]),
    });

    const result = await map.run("g", [
      { tool: "probe", input: {} },
      { tool: "probe", input: {} },
    ]);

    expect(result).toMatchObject({ success: false, actionsExecuted: 1, flagsRaised: 1, haltedByFlag: true });
    const [entry] = map.getLedger();
    expect(entry.critic.verdict).toBe("FLAGGED");
    expect(entry.critic.reason).toBe(
      "Critic said CORRECTED and gave no correction (defaulting to FLAGGED): wrong price"
    );
  });

  const correctProbes = createRuleCritic([
    {
      name: "correct-probes",
      check: ({ action }) =>
        action.tool === "probe"
          ? { verdict: "CORRECTED", reason: "wrong", correction: { tool: "fix", input: {} } }
          : null,
    },
  ]);

  it("CORRECTED with autoCorrect off: the correction is recorded and not applied, and the run stops for a person", async () => {
    const { map, state } = await probing(() => ({ ok: true }), { critic: correctProbes, autoCorrect: false });
    const flagged: string[] = [];
    map.on((event) => {
      if (event.type === "flagged") flagged.push(event.entry.id);
    });

    const result = await map.run("g", [
      { tool: "probe", input: {} },
      { tool: "probe", input: {} },
    ]);

    const [entry] = map.getLedger();
    expect(state).toEqual({ runs: 1, fixes: 0 });
    expect(entry.critic).toEqual({
      verdict: "CORRECTED",
      reason: "wrong",
      correction: { tool: "fix", input: {} },
    });
    expect(result).toMatchObject({
      success: false,
      actionsExecuted: 1,
      correctionsApplied: 0,
      flagsRaised: 1,
      haltedByFlag: true,
      haltEntry: entry.id,
    });
    expect(flagged).toEqual([entry.id]);
  });

  it("with pauseOnFlag off as well, the run goes on and still counts each one", async () => {
    const { map, state } = await probing(() => ({ ok: true }), {
      critic: correctProbes,
      autoCorrect: false,
      pauseOnFlag: false,
    });

    const result = await map.run("g", [
      { tool: "probe", input: {} },
      { tool: "probe", input: {} },
    ]);

    expect(state.runs).toBe(2);
    expect(result).toMatchObject({ success: true, actionsExecuted: 2, flagsRaised: 2, haltedByFlag: false });
  });

  it.each([
    ["holds a number that is not finite", { to: 1 / 0 }],
    ["nests deeper than 64 levels", { to: nested(64) }],
  ])("a verdict whose correction %s: the entry is still written, FLAGGED", async (_label, input) => {
    const said = { verdict: "CORRECTED", reason: "wrong", correction: { tool: "fix", input } };
    const { map, state } = await probing(() => ({ ok: true }), {
      critic: (async () => said) as unknown as CriticFunction,
    });

    const result = await map.execute("g", "probe", {});

    expect(state).toEqual({ runs: 1, fixes: 0 });
    expect(map.getLedger()).toHaveLength(1);
    expect(result.halted).toBe(true);
    expect(result.corrected).toBe(false);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("Recorded in reduced form");
    expect(result.entry.critic.reason).toContain("The verdict before that was CORRECTED");
    expect(result.entry.action.output).toEqual({ ok: true });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a critic's result is recorded as the protocol defines it: members of the result it does not name are left behind", async () => {
    const { map } = await probing(() => ({ ok: true }), {
      critic: (async () => ({
        verdict: "PASS",
        reason: "fine",
        rule: "max-refund",
        confidence: 0.9,
        correction: null,
        cost: { inputTokens: 12, outputTokens: 3, model: "rules", latencyMs: 2 },
      })) as unknown as CriticFunction,
    });

    const { entry } = await map.execute("g", "probe", {});

    expect(entry.critic).toEqual({
      verdict: "PASS",
      reason: "fine",
      cost: { inputTokens: 12, outputTokens: 3, model: "rules", latencyMs: 2 },
    });
    expect(Object.keys(entry.critic).sort()).toEqual(["cost", "reason", "verdict"]);
    // What a store reads back is a ledger entry, and the same one.
    expect(LedgerEntrySchema.parse(JSON.parse(JSON.stringify(entry)))).toEqual(entry);
  });

  it("a cost or a correction that is null counts as not given", async () => {
    const { map } = await probing(() => ({ ok: true }), {
      critic: (async () => ({ verdict: "PASS", reason: "fine", correction: null, cost: null })) as unknown as CriticFunction,
    });

    const result = await map.execute("g", "probe", {});

    expect(result.halted).toBe(false);
    expect(result.entry.critic).toEqual({ verdict: "PASS", reason: "fine" });
  });

  it.each([
    ["with members missing", { model: "rules", latencyMs: 3 }, "is missing or of the wrong type"],
    [
      "that holds NaN",
      { inputTokens: Number.NaN, outputTokens: 1, model: "rules", latencyMs: 3 },
      "has to be a whole number of 0 or more",
    ],
  ])("a cost %s is not the protocol's CriticResult: FLAGGED, and the reason names the member", async (_label, cost, wrong) => {
    const { map, state } = await probing(() => ({ ok: true }), {
      critic: (async () => ({ verdict: "PASS", reason: "fine", cost })) as unknown as CriticFunction,
    });

    const result = await map.execute("g", "probe", {});

    expect(state.runs).toBe(1);
    expect(result.halted).toBe(true);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        `Critic returned a result the protocol does not define (defaulting to FLAGGED): its "cost.inputTokens" ${wrong}. The verdict was PASS: fine`,
    });
    expect(() => LedgerEntrySchema.parse(JSON.parse(JSON.stringify(result.entry)))).not.toThrow();
  });

  it("a result that throws when it is read: FLAGGED", async () => {
    const { map } = await probing(() => ({ ok: true }), {
      critic: (async () => ({
        get verdict(): never {
          throw new Error("proxy revoked");
        },
        reason: "fine",
      })) as unknown as CriticFunction,
    });

    const result = await map.execute("g", "probe", {});

    expect(map.getLedger()).toHaveLength(1);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason: "Critic returned something that is not a verdict (defaulting to FLAGGED)",
    });
  });

  it("a tool that throws something that is not an Error: the entry says what was thrown", async () => {
    const { map } = await probing(() => {
      throw { code: "card_declined" };
    });

    const result = await map.execute("g", "probe", {});

    expect(result.entry.action.output).toEqual({ error: true, message: '{"code":"card_declined"}' });
    expect(result.entry.critic.reason).toBe('Tool execution failed: {"code":"card_declined"}');
  });

  it("a run that maxActions cuts short did not succeed", async () => {
    const map = await MAP.load({ executor: "test", critic: "test", maxActions: 2 }, createRuleCritic([]));
    let runs = 0;
    map.registerTool("probe", "Counts its runs", z.object({}), async () => ({ run: ++runs }));
    map.connectState(() => ({}), () => {});

    const result = await map.run("g", [
      { tool: "probe", input: {} },
      { tool: "probe", input: {} },
      { tool: "probe", input: {} },
    ]);

    expect(runs).toBe(2);
    expect(result).toMatchObject({ success: false, actionsExecuted: 2, flagsRaised: 0, haltedByFlag: false });
  });
});

// ─── RESTORE refuses a write it could not undo ──────────────────────────────

describe("RESTORE capture failure", () => {
  it("capture throws: the tool does not run and a FLAGGED entry says why", async () => {
    const { map, world } = await setup();
    world.failCapture = true;

    const result = await map.execute("g", "setLimit", { id: "acme", limit: 999 });

    expect(world.limits.acme).toBe(100);
    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("was not executed");
    expect(result.entry.critic.reason).toContain("GET /limits timed out");
    expect(result.entry.action.output).toEqual({
      error: true,
      message: "RESTORE capture failed: GET /limits timed out",
    });
    // Nothing ran, so the entry declares nothing to reverse.
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    await map.rollbackTo(result.entry.id);
    expect(world.calls).toEqual([]);
  });

  it("capture returns undefined: the same refusal", async () => {
    const { map, world } = await setup({ pauseOnFlag: false });
    world.captureReturnsUndefined = true;

    const result = await map.execute("g", "setLimit", { id: "acme", limit: 999 });

    expect(world.limits.acme).toBe(100);
    expect(result.halted).toBe(false); // pauseOnFlag: false, as for a failed tool call
    expect(result.entry.critic.reason).toContain("returned undefined");
  });

  it("capture returns a value the ledger cannot hold: the same refusal, since a restart could not restore from it", async () => {
    const { map, world } = await setup();
    world.captureReturns = { id: "acme", limit: 100n };

    const result = await map.execute("g", "setLimit", { id: "acme", limit: 999 });

    expect(world.limits.acme).toBe(100);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("capture() returned a value the ledger cannot record");
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    expect(result.entry.action.capturedState).toBeUndefined();
  });
});

// ─── The ledger records copies ──────────────────────────────────────────────

describe("the ledger records copies, taken when it is given a value", () => {
  const pass = { verdict: "PASS" as const, reason: "ok" };

  it("Ledger.append: the caller's objects can change afterwards, and the entry does not", async () => {
    const ledger = new Ledger();
    const action = { tool: "t", input: { n: 1 }, output: { list: [1] } };
    const state = { count: 1 };

    const entry = await ledger.append(action, state, state, pass);
    action.input.n = 2;
    action.output.list.push(2);
    state.count = 2;

    expect(entry.action).toEqual({ tool: "t", input: { n: 1 }, output: { list: [1] } });
    expect(entry.snapshots.before).toEqual({ count: 1 });
    expect(verifyChain([...ledger.getEntries()])).toEqual({ valid: true });
  });

  it("what is hashed is what a store holds: a value JSON writes differently is recorded as JSON writes it", async () => {
    const ledger = new Ledger();
    const holes = [1, 2, 3];
    delete holes[1];

    const entry = await ledger.append(
      { tool: "t", input: {}, output: { when: new Date(0), callback: () => 1, holes, boxed: new Number(5) } },
      {},
      {},
      pass
    );

    expect(entry.action.output).toEqual({ when: "1970-01-01T00:00:00.000Z", holes: [1, null, 3], boxed: 5 });
    expect(verifyChain(JSON.parse(JSON.stringify(ledger.getEntries())))).toEqual({ valid: true });
  });

  it("a capture that hands back the record itself: the rollback puts back the value from before the write", async () => {
    const db = { acme: { id: "acme", limit: 100 } };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineRestoreTool({
        name: "setLimit",
        description: "Set a credit limit",
        inputSchema: z.object({ limit: z.number() }),
        capture: async () => db.acme, // the record, not a copy of it
        execute: async ({ limit }) => {
          db.acme.limit = limit;
          return db.acme;
        },
        restore: async (captured: { limit: number }) => {
          db.acme.limit = captured.limit;
        },
      })
    );
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "setLimit", { limit: 999 });

    expect(entry.action.capturedState).toEqual({ id: "acme", limit: 100 });
    await map.rollbackTo(entry.id);
    expect(db.acme.limit).toBe(100);
  });

  it("what a tool returned is copied as it returns: a tool that goes on changing it changes no entry", async () => {
    const record = { id: "acme", limit: 0 };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("setLimit", "Set a credit limit", z.object({ limit: z.number() }), async ({ limit }) => {
      record.limit = limit;
      return record;
    });
    map.connectState(() => ({}), () => {});

    await map.execute("g", "setLimit", { limit: 200 });
    await map.execute("g", "setLimit", { limit: 300 });

    expect(map.getLedger().map((e) => e.action.output)).toEqual([
      { id: "acme", limit: 200 },
      { id: "acme", limit: 300 },
    ]);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("the copy is taken when the tool returns, not when the entry is written: what changes while the critic reads is not recorded", async () => {
    const record = { id: "acme", limit: 0 };
    const critic: CriticFunction = async () => {
      record.limit = -1; // the application moves on while the critic is at work
      return { verdict: "PASS", reason: "ok" };
    };
    const map = await MAP.load({ executor: "test", critic: "test" }, critic);
    map.registerTool("setLimit", "Set a credit limit", z.object({ limit: z.number() }), async ({ limit }) => {
      record.limit = limit;
      return record;
    });
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "setLimit", { limit: 200 });

    expect(entry.action.output).toEqual({ id: "acme", limit: 200 });
  });

  it("a critic that redacts what it is given, in place: the record keeps what ran, and compensate is given it", async () => {
    const redact = (value: unknown): void => {
      if (typeof value !== "object" || value === null) return;
      const holder = value as Record<string, unknown>;
      for (const key of Object.keys(holder)) {
        if (key === "card") holder[key] = "****";
        else redact(holder[key]);
      }
    };
    const sentToTheModel: unknown[] = [];
    const critic: CriticFunction = async (params) => {
      const { action, stateBefore, stateAfter, previousActions } = params;
      for (const part of [action, stateBefore, stateAfter, previousActions]) redact(part);
      sentToTheModel.push(JSON.parse(JSON.stringify({ action, stateAfter, previousActions })));
      return { verdict: "PASS", reason: "ok" };
    };
    const app = { card: "" };
    const compensated: unknown[] = [];
    const map = await MAP.load({ executor: "test", critic: "test" }, critic);
    map.addTool(
      defineCompensateTool({
        name: "charge",
        description: "Charge a card",
        inputSchema: z.object({ card: z.string(), amount: z.number() }),
        execute: async ({ card }) => {
          app.card = card;
          return { chargeId: `ch_${card.slice(-4)}`, card };
        },
        compensate: async (input, output) => {
          compensated.push({ input, output });
        },
      })
    );
    map.connectState(() => app, () => {});

    const first = await map.execute("g", "charge", { card: "4242424242424242", amount: 5 });
    await map.execute("g", "charge", { card: "4000056655665556", amount: 6 });

    // The critic saw no card number, in the action, the state or the history.
    expect(JSON.stringify(sentToTheModel)).not.toContain("4242424242424242");
    expect(JSON.stringify(sentToTheModel)).not.toContain("4000056655665556");
    // The ledger holds what ran.
    expect(first.entry.action.input).toEqual({ card: "4242424242424242", amount: 5 });
    expect(first.entry.snapshots.after).toEqual({ card: "4242424242424242" });
    expect(map.verifyIntegrity()).toEqual({ valid: true });

    await map.rollbackTo(first.entry.id);

    expect(compensated).toEqual([
      { input: { card: "4000056655665556", amount: 6 }, output: { chargeId: "ch_5556", card: "4000056655665556" } },
      { input: { card: "4242424242424242", amount: 5 }, output: { chargeId: "ch_4242", card: "4242424242424242" } },
    ]);
  });

  it("a reverser that changes what it is given does not change the ledger", async () => {
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineCompensateTool({
        name: "charge",
        description: "Charge a card",
        inputSchema: z.object({ amount: z.number() }),
        execute: async ({ amount }) => ({ chargeId: "ch_1", amount }),
        compensate: async (input, output) => {
          (input as Record<string, unknown>).amount = 0;
          (output as Record<string, unknown>).refunded = true;
        },
      })
    );
    map.connectState(() => ({}), () => {});
    const { entry } = await map.execute("g", "charge", { amount: 5 });

    await map.rollbackTo(entry.id);

    expect(map.getLedger()[0].action).toMatchObject({ input: { amount: 5 }, output: { chargeId: "ch_1", amount: 5 } });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("restore() too: what it does to the captured state it is given does not reach the entry", async () => {
    const limits: Record<string, number> = { acme: 100 };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineRestoreTool({
        name: "setLimit",
        description: "Set a credit limit",
        inputSchema: z.object({ limit: z.number() }),
        capture: async () => ({ id: "acme", limit: limits.acme }),
        execute: async ({ limit }) => {
          limits.acme = limit;
          return { ok: true };
        },
        restore: async (captured: { id: string; limit: number; restoredAt?: string }) => {
          limits[captured.id] = captured.limit;
          captured.restoredAt = "now";
          captured.limit = -1;
        },
      })
    );
    map.connectState(() => ({}), () => {});
    const { entry } = await map.execute("g", "setLimit", { limit: 5 });

    await map.rollbackTo(entry.id);

    expect(limits.acme).toBe(100);
    expect(map.getLedger()[0].action.capturedState).toEqual({ id: "acme", limit: 100 });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("the state a rollback returns is a copy: changing it does not change the ledger's snapshot", async () => {
    const { map } = await setup();
    const { entry } = await map.execute("g", "note", {});

    const result = await map.rollbackTo(entry.id);
    (result.state as { notes: number }).notes = 42;

    expect(map.getLedger()[0].snapshots.before).toEqual({ notes: 0 });
  });

  it("a getState that hands out the live object: each snapshot is the state when it was read", async () => {
    let app = { notes: 0 };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("note", "Add a note", z.object({}), async () => {
      app.notes++;
      return {};
    });
    map.connectState(
      () => app,
      (state) => {
        app = state as { notes: number };
      }
    );

    const { entry } = await map.execute("g", "note", {});

    expect(entry.snapshots).toEqual({ before: { notes: 0 }, after: { notes: 1 } });
    await map.rollbackTo(entry.id);
    expect(app).toEqual({ notes: 0 });

    // The state handed to setState is a copy too: the app goes on changing
    // it, and the ledger's snapshot stays what it was.
    app.notes = 42;
    expect(map.getLedger()[0].snapshots.before).toEqual({ notes: 0 });
  });
});

// ─── One write at a time ────────────────────────────────────────────────────

describe("writes to the ledger take turns", () => {
  const pass = { verdict: "PASS" as const, reason: "ok" };
  const action = (tool: string) => ({ tool, input: {}, output: null });

  it("entries asked for together are written one after another, in the order they were asked for", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));

    const writes = Promise.all(["a", "b", "c"].map((tool) => ledger.append(action(tool), {}, {}, pass)));
    await tick();

    // The first is with the store. The others are not built until it is in.
    expect(ledger.getEntries().map((e) => e.action.tool)).toEqual(["a"]);
    expect(ledger.writing).toBe(true);

    release();
    const entries = await writes;

    expect(entries.map((e) => e.sequence)).toEqual([0, 1, 2]);
    expect(store.rows.map((row) => row.action.tool)).toEqual(["a", "b", "c"]);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
    expect(ledger.writing).toBe(false);
  });

  it("two writes the store refuses, asked for together: neither stays in memory, and the next entry chains to the last one stored", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    const first = await ledger.append(action("a"), {}, {}, pass);
    store.failAppend = true;

    const refused = await Promise.allSettled([
      ledger.append(action("b"), {}, {}, pass),
      ledger.append(action("c"), {}, {}, pass),
    ]);

    expect(refused.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(ledger.getEntries()).toHaveLength(1);

    store.failAppend = false;
    const next = await ledger.append(action("d"), {}, {}, pass);

    expect(next.sequence).toBe(1);
    expect(next.parentHash).toBe(first.hash);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
    expect(verifyChain([...ledger.getEntries()])).toEqual({ valid: true });
  });

  it("a store that wrote the entry and lost the reply: the entry is in the ledger", async () => {
    const store = memoryStore();
    const { map } = await setup({ store });
    store.loseReply = true;

    const first = await map.execute("g", "charge", { amount: 10 });
    const second = await map.execute("g", "charge", { amount: 20 });

    expect(first.entry.critic.verdict).toBe("PASS");
    expect(second.entry.sequence).toBe(1);
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE", "charge:ACTIVE"]);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
  });

  it("Ledger.rollbackTo, called while an entry is being written, waits its turn", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    const first = await ledger.append(action("a"), {}, {}, pass);
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));

    const second = ledger.append(action("b"), {}, {}, pass);
    const rollback = ledger.rollbackTo(first.id);
    await tick();

    // "b" is with the store. The rollback entry is not built until it is in.
    expect(ledger.getEntries().map((e) => e.action.tool)).toEqual(["a", "b"]);

    release();
    await Promise.all([second, rollback]);

    const done = ["a:ROLLED_BACK", "b:ROLLED_BACK", "ROLLBACK:ACTIVE"];
    expect(statuses(ledger.getEntries())).toEqual(done);
    expect(statuses(store.rows)).toEqual(done);
    expect(store.rows.map((row) => row.sequence)).toEqual([0, 1, 2]);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
  });

  it("a ledger loaded with a gap in its sequence numbers: the next entry gets a number no entry has", async () => {
    const store = memoryStore();
    const written = new Ledger({ store });
    for (const tool of ["a", "b", "c"]) await written.append(action(tool), {}, {}, pass);
    store.rows.splice(1, 1); // the middle row is gone

    const ledger = await Ledger.load({ store });
    const next = await ledger.append(action("d"), {}, {}, pass);

    expect(next.sequence).toBe(3);
    expect(store.rows.map((row) => row.sequence)).toEqual([0, 2, 3]);
  });

  it("a rollback that starts while an entry is still being written waits for it, and reverses it once", async () => {
    const store = memoryStore();
    const { map, world } = await setup({ store });
    const first = await map.execute("g", "charge", { amount: 10 });
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));

    // The second charge has gone through; its entry is in memory, and the
    // store has not confirmed it.
    const second = map.execute("g", "charge", { amount: 20 });
    await tick();
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE", "charge:ACTIVE"]);
    expect(store.rows).toHaveLength(1);

    const rollback = map.rollbackTo(first.entry.id);
    await tick();
    expect(world.calls).toEqual([]); // nothing is reversed before the store holds what is to be marked

    release();
    await Promise.all([rollback, second]);

    expect(world.calls).toEqual(["refund:ch_2", "refund:ch_1"]);
    const done = ["charge:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"];
    expect(statuses(map.getLedger())).toEqual(done);
    expect(statuses(store.rows)).toEqual(done);
    await expect(map.rollbackTo(first.entry.id)).rejects.toThrow("is already rolled back");
    expect(world.charges.get("ch_2")!.refunded).toBe(1);
  });

  it("reset() clears the store first: if the store refuses, memory still matches it", async () => {
    const store = memoryStore();
    const { map } = await setup({ store });
    await map.execute("g", "note", {});
    store.failClear = true;

    await expect(map.reset()).rejects.toThrow("SQLITE_BUSY");

    expect(map.getLedger()).toHaveLength(1);
    expect(store.rows).toHaveLength(1);
  });
});

// ─── The connected state ────────────────────────────────────────────────────

describe("the connected state is captured when it is read", () => {
  it("a state MAP cannot record: the call does not happen, and execute() says why", async () => {
    let runs = 0;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("debit", "Debit the account", z.object({}), async () => ({ run: ++runs }));
    map.connectState(() => ({ balance: 100n }), () => {});

    await expect(map.execute("g", "debit", {})).rejects.toThrow(
      'Tool "debit" was not executed: the connected state could not be recorded'
    );

    expect(runs).toBe(0);
    expect(map.getLedger()).toHaveLength(0);
  });

  it("a state that holds a cycle: the call does not happen, and the reason is one line", async () => {
    const state: Record<string, unknown> = { name: "ledger" };
    state.self = state;
    let runs = 0;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("debit", "Debit the account", z.object({}), async () => ({ run: ++runs }));
    map.connectState(() => state, () => {});

    const error: Error = await map.execute("g", "debit", {}).then(
      () => new Error("execute() resolved"),
      (thrown: Error) => thrown
    );

    expect(error.message).toBe(
      'Tool "debit" was not executed: the connected state could not be recorded (a cycle is not JSON)'
    );
    expect(runs).toBe(0);
  });

  it("getState throws once the tool has run: the call is recorded, FLAGGED, without asking the critic, and can be rolled back", async () => {
    let reads = 0;
    let asked = 0;
    const refunds: string[] = [];
    const map = await MAP.load({ executor: "test", critic: "test" }, async () => {
      asked++;
      return { verdict: "PASS", reason: "ok" };
    });
    map.addTool(
      defineCompensateTool({
        name: "charge",
        description: "Charge a card",
        inputSchema: z.object({ amount: z.number() }),
        execute: async ({ amount }) => ({ chargeId: "ch_1", amount }),
        compensate: async (_input, output) => {
          refunds.push(output.chargeId);
        },
      })
    );
    map.connectState(
      () => {
        if (++reads === 2) throw new Error("state store unreachable");
        return { n: 1 };
      },
      () => {}
    );

    const result = await map.execute("g", "charge", { amount: 5 });

    expect(asked).toBe(0);
    expect(result.halted).toBe(true);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        'Action "charge" ran, and the state after it could not be read (state store unreachable); its snapshot is the string "[unreadable]"',
    });
    expect(result.entry.snapshots).toEqual({ before: { n: 1 }, after: "[unreadable]" });
    expect(result.entry.action.reversalStrategy).toBe("COMPENSATE");
    expect(map.verifyIntegrity()).toEqual({ valid: true });

    await map.rollbackTo(result.entry.id);
    expect(refunds).toEqual(["ch_1"]);
  });

  it("a tool that leaves the state unrecordable: the call is recorded with that state in reduced form, and the next call does not start", async () => {
    const app: Record<string, unknown> = { balance: 100 };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("open", "Open an account", z.object({}), async () => {
      app.balance = 100n;
      return { ok: true };
    });
    map.connectState(() => app, () => {});

    const result = await map.execute("g", "open", {});

    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain('Action "open" ran, and the state after it could not be recorded as it was');
    expect(result.entry.critic.reason).toContain("its snapshot is in reduced form");
    expect(result.entry.snapshots).toEqual({ before: { balance: 100 }, after: { balance: "100" } });
    expect(map.verifyIntegrity()).toEqual({ valid: true });

    await expect(map.execute("g", "open", {})).rejects.toThrow("the connected state could not be recorded");
    expect(map.getLedger()).toHaveLength(1);
  });

  it("the state cannot be read when a correction is about to run: the correction does not run, and a FLAGGED entry names the action it was for", async () => {
    let reads = 0;
    let fixes = 0;
    const map = await MAP.load(
      { executor: "test", critic: "test" },
      createRuleCritic([
        {
          name: "correct-probes",
          check: ({ action }) =>
            action.tool === "probe"
              ? { verdict: "CORRECTED", reason: "wrong", correction: { tool: "fix", input: {} } }
              : null,
        },
      ])
    );
    map.registerTool("probe", "Does something", z.object({}), async () => ({ ok: true }));
    map.registerTool("fix", "A correction", z.object({}), async () => ({ fixed: ++fixes }));
    map.connectState(
      () => {
        if (++reads === 3) throw new Error("state store unreachable");
        return { read: reads };
      },
      () => {}
    );

    const result = await map.execute("g", "probe", {});

    const [rejected, refusal] = map.getLedger();
    expect(fixes).toBe(0);
    expect(result).toMatchObject({ halted: true, corrected: false });
    expect(result.entry.id).toBe(refusal.id);
    expect(refusal.action).toEqual({
      tool: "fix",
      input: {},
      output: {
        error: true,
        message: "Not executed: the connected state could not be read (state store unreachable)",
        correctionFor: rejected.id,
      },
    });
    expect(refusal.critic.verdict).toBe("FLAGGED");
    // Its snapshots repeat the last state MAP captured: the one after the rejected action.
    expect(refusal.snapshots).toEqual({ before: { read: 2 }, after: { read: 2 } });

    // The safe point is before the action the critic rejected.
    await map.rollbackToSafe();
    expect(statuses(map.getLedger())).toEqual(["probe:ROLLED_BACK", "fix:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });
});

// ─── What a store reads back ────────────────────────────────────────────────

describe("every entry the executor writes is one a store can read back", () => {
  const readBack = (entry: LedgerEntry) => LedgerEntrySchema.parse(JSON.parse(JSON.stringify(entry)));

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a JSON string nobody parsed", '{"amount":5}'],
    ["an array", [{ amount: 5 }]],
  ])("input that is %s: refused, with {} as the entry's input and what was sent beside it", async (_label, sent) => {
    const { map, world } = await setup();

    const result = await map.execute("g", "charge", sent as never);

    const output = result.entry.action.output as Record<string, unknown>;
    expect(world.charges.size).toBe(0);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.action.input).toEqual({});
    expect("received" in output).toBe(sent !== undefined);
    expect(output.received).toEqual(sent);
    expect(readBack(result.entry)).toEqual(result.entry);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a tool whose schema takes something other than an object: refused, since the ledger records a JSON object", async () => {
    let ran = false;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("echo", "Say it back", z.string(), async (text) => {
      ran = true;
      return text;
    });
    map.connectState(() => ({}), () => {});

    const result = await map.execute("g", "echo", "hello" as never);

    expect(ran).toBe(false);
    expect(result.entry.critic.reason).toBe('Action "echo" was not executed: its input is not a JSON object');
    expect(result.entry.action).toEqual({
      tool: "echo",
      input: {},
      output: { error: true, message: "Not executed: its input is not a JSON object", received: "hello" },
    });
    expect(readBack(result.entry)).toEqual(result.entry);
  });

  it('an input with a member named "__proto__", at any depth, is refused before the schema reads it', async () => {
    // JSON.parse makes "__proto__" an ordinary member. A schema that keeps
    // unknown keys would then make its value the prototype of what the tool
    // receives, and `input.approved` would read true without being sent.
    const seen: unknown[] = [];
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("grant", "Grant access", z.looseObject({ user: z.string() }), async (input) => {
      seen.push(input);
      return {};
    });
    map.connectState(() => ({}), () => {});

    const top = await map.execute("g", "grant", JSON.parse('{"user":"u_1","__proto__":{"approved":true}}'));
    const nested = await map.execute(
      "g",
      "grant",
      JSON.parse('{"user":"u_1","options":[{"__proto__":{"approved":true}}]}')
    );

    expect(seen).toEqual([]);
    for (const { entry } of [top, nested]) {
      expect(entry.critic).toEqual({
        verdict: "FLAGGED",
        reason: 'Action "grant" was not executed: its input has a member named "__proto__"',
      });
      expect(entry.action.input).toEqual({});
    }
    // What was sent is on the record, as data.
    const received = (top.entry.action.output as { received: object }).received;
    expect(Object.keys(received)).toEqual(["user", "__proto__"]);
    expect(Object.getPrototypeOf(received)).toBe(Object.prototype);
    expect(readBack(top.entry).action.input).toEqual({});
    expect(map.verifyIntegrity()).toEqual({ valid: true });
    expect(verifyChain(JSON.parse(JSON.stringify(map.getLedger())))).toEqual({ valid: true });
  });

  it("a schema that makes something JSON cannot write of the input: the record keeps what was sent, and compensate is given it", async () => {
    const seen = { execute: [] as unknown[], compensate: [] as unknown[] };
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineCompensateTool({
        name: "tag",
        description: "Tag an account",
        inputSchema: z.object({
          tags: z.array(z.string()).transform((list) => new Set(list)),
          from: z.coerce.date(),
        }),
        execute: async (input) => {
          seen.execute.push(input);
          return { tagged: input.tags.size };
        },
        compensate: async (input) => {
          seen.compensate.push(input);
        },
      })
    );
    map.connectState(() => ({}), () => {});
    const sent = { tags: ["vip", "eu"], from: "2026-12-19" };

    const { entry } = await map.execute("g", "tag", sent);

    expect(seen.execute).toEqual([{ tags: new Set(["vip", "eu"]), from: new Date("2026-12-19") }]);
    expect(entry.critic.verdict).toBe("PASS");
    expect(entry.action.input).toEqual(sent);

    await map.rollbackTo(entry.id);

    expect(seen.compensate).toEqual([sent]);
  });
});

// ─── Ledgers from before ────────────────────────────────────────────────────

describe("a ledger written by an earlier version", () => {
  /** 0.2.0 recorded a correction with no reversal strategy, whatever its tool declared. */
  async function writtenBy020(correctionTool: "charge" | "note") {
    const store = memoryStore();
    const old = await Ledger.load({ store });
    const rejected = await old.append(
      { tool: "note", input: {}, output: { notes: 1 } },
      { notes: 0 },
      { notes: 1 },
      { verdict: "CORRECTED", reason: "wrong", correction: { tool: correctionTool, input: { amount: 5 } } }
    );
    const correction = await old.append(
      { tool: correctionTool, input: { amount: 5 }, output: { chargeId: "ch_1", amount: 5 } },
      { notes: 1 },
      { notes: 1 },
      { verdict: "PASS", reason: "Auto-correction applied" }
    );
    return { store, rejected, correction };
  }

  it("a 0.2.0 correction whose tool reverses its calls today: the rollback stops before any reverser runs, and goes through once it is reversed by hand", async () => {
    const { store, rejected, correction } = await writtenBy020("charge");
    const { map, world } = await setup({ store });

    const error = await expectRollbackError(map.rollbackTo(rejected.id));

    expect(error.phase).toBe("plan");
    expect(error.entryId).toBe(correction.id);
    expect(error.message).toContain("is a correction that 0.2.0 recorded with no reversal strategy");
    expect(world.calls).toEqual([]);
    expect(statuses(map.getLedger())).toEqual(["note:ACTIVE", "charge:ACTIVE"]);

    const result = await map.rollbackTo(rejected.id, { skip: [correction.id] });

    expect(result.entriesReverted).toBe(2);
    expect(world.calls).toEqual([]);
    expect(statuses(map.getLedger())).toEqual(["note:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });

  it("a 0.2.0 correction whose tool declares nothing to reverse is rolled back as before", async () => {
    const { store, rejected } = await writtenBy020("note");
    const { map } = await setup({ store });

    const result = await map.rollbackTo(rejected.id);

    expect(result.entriesReverted).toBe(2);
    expect(statuses(map.getLedger())).toEqual(["note:ROLLED_BACK", "note:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });

  it("an entry loaded with no status is ACTIVE, as the protocol says: a rollback reverses it", async () => {
    const store = memoryStore();
    const before = await setup({ store });
    const { entry } = await before.map.execute("g", "charge", { amount: 10 });
    for (const row of store.rows) delete (row as Partial<LedgerEntry>).status;

    const { map, world } = await setup({ store });
    world.charges.set("ch_1", { amount: 10, refunded: 0 });
    await map.rollbackTo(entry.id);

    expect(world.calls).toEqual(["refund:ch_1"]);
    expect(map.getLedger()[0].status).toBe("ROLLED_BACK");
  });
});

// ─── Nesting ────────────────────────────────────────────────────────────────

describe("a value nested deeper than 64 levels is not recorded as it is", () => {
  const tooDeep = `nested deeper than ${MAX_NESTING} levels`;

  // Where a deep value stops being something this engine can hash, or write
  // as JSON at all, depends on how much stack is left at that moment. The
  // bound is fixed, so the outcome is the same wherever the call is made.
  it.each([65, 2_000, 8_000, 30_000, 120_000, 500_000])(
    "a tool that returns a value nested %i deep: the call is recorded, with a note in place of the value",
    async (levels) => {
      const { map, state } = await probing(() => nested(levels));

      const result = await map.execute("g", "probe", {});

      expect(state.runs).toBe(1);
      expect(map.getLedger()).toHaveLength(1);
      expect(result.halted).toBe(true);
      expect(result.entry.critic.verdict).toBe("FLAGGED");
      expect(result.entry.critic.reason).toContain("Recorded in reduced form");
      expect(result.entry.action.output).toEqual({ unrecordable: expect.any(String) });
      if (levels <= 2_000) expect(result.entry.action.output).toEqual({ unrecordable: tooDeep });
      expect(map.verifyIntegrity()).toEqual({ valid: true });
    }
  );

  it("64 levels is recorded as it is", async () => {
    const { map } = await probing(() => nested(64));

    const { entry } = await map.execute("g", "probe", {});

    expect(entry.critic.verdict).toBe("PASS");
    expect(entry.action.output).toEqual(nested(64));
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("an input: the tool does not run", async () => {
    let runs = 0;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("plant", "Plant a tree", z.object({ tree: z.any() }), async () => ({ run: ++runs }));
    map.connectState(() => ({}), () => {});

    const fits = await map.execute("g", "plant", { tree: nested(63) });
    const refused = await map.execute("g", "plant", { tree: nested(64) });

    expect(fits.entry.critic.verdict).toBe("PASS");
    expect(runs).toBe(1);
    expect(refused.halted).toBe(true);
    expect(refused.entry.critic.reason).toContain(
      `Action "plant" was not executed: its input holds a value the ledger cannot record`
    );
    expect(refused.entry.action.input).toEqual({ unrecordable: tooDeep });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("what capture() returned: the tool does not run", async () => {
    const { map, world } = await setup();
    world.captureReturns = nested(65);

    const result = await map.execute("g", "setLimit", { id: "acme", limit: 500 });

    expect(world.limits.acme).toBe(100);
    expect(result.entry.critic.reason).toContain(`capture() returned a value the ledger cannot record (${tooDeep})`);
  });

  it("the connected state before a call: the call does not happen", async () => {
    let runs = 0;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("probe", "Counts its runs", z.object({}), async () => ({ run: ++runs }));
    map.connectState(() => nested(65), () => {});

    await expect(map.execute("g", "probe", {})).rejects.toThrow(
      `Tool "probe" was not executed: the connected state could not be recorded (${tooDeep})`
    );

    expect(runs).toBe(0);
    expect(map.getLedger()).toHaveLength(0);
  });

  it("the connected state after a call: the call is recorded, FLAGGED, with a note in place of the state", async () => {
    let app: unknown = nested(64);
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("grow", "Add a level", z.object({}), async () => {
      app = [app];
      return { ok: true };
    });
    map.connectState(() => app, () => {});

    const result = await map.execute("g", "grow", {});

    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain(`the state after it could not be recorded as it was (${tooDeep})`);
    expect(result.entry.snapshots).toEqual({ before: nested(64), after: { unrecordable: tooDeep } });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("Ledger.append: the write is refused, and nothing is written", async () => {
    const ledger = new Ledger();
    const pass = { verdict: "PASS" as const, reason: "ok" };
    const action = (output: unknown) => ({ tool: "t", input: {}, output });

    await expect(ledger.append(action(nested(65)), {}, {}, pass)).rejects.toThrow(tooDeep);
    await expect(ledger.append(action(1), nested(65), {}, pass)).rejects.toThrow(tooDeep);
    expect(ledger.getEntries()).toHaveLength(0);

    await ledger.append(action(nested(64)), nested(64), {}, pass);
    expect(ledger.getEntries()).toHaveLength(1);
  });

  it("a ledger that already holds a deeper value is verified and rolled back as before", async () => {
    // Written before there was a bound, or by the Python package.
    const deep = nested(200);
    const before = { notes: 0, tree: deep };
    const stateHash = sha256(serializeState(before));
    const row: LedgerEntry = {
      id: randomUUID(),
      sequence: 0,
      timestamp: "2026-04-25T00:00:00.000Z",
      action: {
        tool: "charge",
        input: { amount: 10, trace: deep },
        output: { chargeId: "ch_1", amount: 10, trace: deep },
        reversalStrategy: "COMPENSATE",
      },
      stateBefore: stateHash,
      stateAfter: stateHash,
      snapshots: { before, after: before },
      parentHash: "0".repeat(64),
      hash: "",
      critic: { verdict: "PASS", reason: "ok" },
      status: "ACTIVE",
    };
    row.hash = computeEntryHash(0, row.action, row.stateBefore, row.stateAfter, row.parentHash, row.critic);
    const store = memoryStore();
    store.rows.push(row);

    const { map, world } = await setup({ store });
    world.charges.set("ch_1", { amount: 10, refunded: 0 });
    expect(map.verifyIntegrity()).toEqual({ valid: true });

    await map.rollbackTo(row.id);

    expect(world.calls).toEqual(["refund:ch_1"]);
    expect(world.compensations).toEqual([{ input: row.action.input, output: row.action.output }]);
    expect(world.app).toEqual(before);
    expect(statuses(map.getLedger())).toEqual(["charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
    expect(verifyChain(store.rows)).toEqual({ valid: true });
  });
});

// ─── What a store says, and when ────────────────────────────────────────────

describe("what a store says, and when", () => {
  const pass: CriticResult = { verdict: "PASS", reason: "ok" };
  const action = (tool: string) => ({ tool, input: {}, output: null });
  const toolsOf = (entries: readonly LedgerEntry[]) => entries.map((e) => e.action.tool);

  it("a store that answers a miss with null: an entry it refused is not kept", async () => {
    const store = memoryStore();
    const lookup = store.getEntry;
    // Some stores answer "no such entry" with null (a driver's `findOne`, a hand-written `?? null`).
    store.getEntry = (async (id: string) => (await lookup(id)) ?? null) as typeof store.getEntry;
    const ledger = new Ledger({ store });
    await ledger.append(action("a"), {}, {}, pass);

    store.failAppend = true;
    await expect(ledger.append(action("b"), {}, {}, pass)).rejects.toThrow("SQLITE_BUSY");
    store.failAppend = false;
    await ledger.append(action("c"), {}, {}, pass);

    expect(toolsOf(ledger.getEntries())).toEqual(["a", "c"]);
    expect(toolsOf(store.rows)).toEqual(["a", "c"]);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
  });

  it("a store that refuses an entry and then cannot be asked: the entry is not kept", async () => {
    const store = memoryStore();
    store.failAppend = true;
    store.getEntry = async () => {
      throw new Error("ETIMEDOUT: no reply from the database");
    };
    const ledger = new Ledger({ store });

    await expect(ledger.append(action("a"), {}, {}, pass)).rejects.toThrow("SQLITE_BUSY");

    expect(ledger.getEntries()).toHaveLength(0);
  });

  it("a reload takes its turn: an entry written while it reads the store is not lost from memory", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    await ledger.append(action("a"), {}, {}, pass);

    // The reload has read the store's rows and has not yet returned them.
    const read = store.getEntries;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    store.getEntries = async () => {
      const rows = await read();
      await held;
      return rows;
    };

    const reload = ledger.init();
    const write = ledger.append(action("b"), {}, {}, pass);
    await tick();
    release();
    await Promise.all([reload, write]);

    expect(toolsOf(ledger.getEntries())).toEqual(["a", "b"]);
    expect(toolsOf(store.rows)).toEqual(["a", "b"]);
    expect(verifyChain([...ledger.getEntries()])).toEqual({ valid: true });
  });

  it("a reload asked for while an entry is being written, which the store then refuses: memory holds what the store holds", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    await ledger.append(action("a"), {}, {}, pass);

    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));
    store.failAppend = true;
    const refused = ledger.append(action("b"), {}, {}, pass).then(
      () => "written",
      (error: Error) => error.message
    );
    await tick();
    const reload = ledger.init();
    release();

    expect(await refused).toContain("SQLITE_BUSY");
    await reload;
    store.holdAppend = null;
    store.failAppend = false;

    expect(toolsOf(ledger.getEntries())).toEqual(["a"]);
    const next = await ledger.append(action("c"), {}, {}, pass);
    expect(next.sequence).toBe(1);
    expect(verifyChain(store.rows)).toEqual({ valid: true });
  });

  it("rollbackToSafe waits for the writes under way: an entry the store then refuses is not its safe point", async () => {
    const store = memoryStore();
    const { map, world } = await setup({ store });
    await map.execute("goal", "charge", { amount: 10 });

    // The flagged entry of the next call is with the store, which will refuse it.
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));
    store.failAppend = true;
    const call = map.execute("goal", "boom", {}).then(
      () => "recorded",
      (error: Error) => error.message
    );
    while (map.getLedger().length < 2) await tick();

    const rollback = map.rollbackToSafe();
    await tick();
    release();

    expect(await call).toContain("SQLITE_BUSY");
    expect(await rollback).toBeNull();
    expect(world.calls).toEqual([]);
    expect(statuses(map.getLedger())).toEqual(["charge:ACTIVE"]);
  });
});

// ─── A run reports its result ───────────────────────────────────────────────

describe("run() returns its result once its entries are written", () => {
  it("the state cannot be read after the tool ran: the result names the entry, and nothing is thrown", async () => {
    let broken = false;
    let charges = 0;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.registerTool("charge", "Charge a card", z.object({}), async () => {
      charges++;
      broken = true;
      return { chargeId: `ch_${charges}` };
    });
    map.connectState(
      () => {
        if (broken) throw new Error("state store unreachable");
        return {};
      },
      () => {}
    );

    const result = await map.run("goal", [
      { tool: "charge", input: {} },
      { tool: "charge", input: {} },
    ]);

    const [entry] = map.getLedger();
    expect(charges).toBe(1);
    expect(entry.critic.verdict).toBe("FLAGGED");
    expect(result).toMatchObject({ success: false, haltedByFlag: true, actionsExecuted: 1, flagsRaised: 1 });
    expect(result.haltEntry).toBe(entry.id);
    expect(result.finalState).toBeUndefined();
  });
});

// ─── What capture() returns ─────────────────────────────────────────────────

describe("capture() has to return what restore() will be given", () => {
  class Money {
    constructor(public cents: number) {}
  }

  it.each([
    ["a Map", () => new Map([["limit", 100]])],
    ["a Set", () => new Set(["vip"])],
    ["a Date", () => ({ id: "acme", since: new Date("2026-01-01T00:00:00Z") })],
    ["a class instance", () => new Money(100)],
  ])("capture() returns %s, which JSON would change: the tool does not run", async (_what, make) => {
    const { map, world } = await setup();
    world.captureReturns = make();

    const result = await map.execute("goal", "setLimit", { id: "acme", limit: 900 });

    expect(world.limits.acme).toBe(100);
    expect(result.halted).toBe(true);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("capture() returned a value JSON would change");
    expect(result.entry.action.output).toMatchObject({ error: true });
    expect(result.entry.action.reversalStrategy).toBeUndefined();
    expect(map.getLedger()).toHaveLength(1);
  });

  it("a capture() that changes its input: the entry records what execute() was then given", async () => {
    const limits: Record<string, number> = { acme: 100 };
    let ranWith: unknown;
    const map = await MAP.load({ executor: "test", critic: "test" }, createRuleCritic([]));
    map.addTool(
      defineRestoreTool({
        name: "setLimit",
        description: "Set a credit limit",
        inputSchema: z.object({ id: z.string(), limit: z.number(), previous: z.number().optional() }),
        capture: async (input) => {
          input.previous = limits[input.id];
          input.limit = Math.min(input.limit, 500);
          return { id: input.id, limit: limits[input.id] };
        },
        execute: async (input) => {
          ranWith = { ...input };
          limits[input.id] = input.limit;
          return { ok: true };
        },
        restore: async (captured: { id: string; limit: number }) => {
          limits[captured.id] = captured.limit;
        },
      })
    );
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("goal", "setLimit", { id: "acme", limit: 900 });

    expect(ranWith).toEqual({ id: "acme", limit: 500, previous: 100 });
    expect(entry.action.input).toEqual(ranWith);
    expect(entry.action.capturedState).toEqual({ id: "acme", limit: 100 });
  });
});

// ─── A critic's result, to the letter ───────────────────────────────────────

describe("a critic's result is written as the protocol defines it, or the action is flagged", () => {
  const cost = { inputTokens: 12, outputTokens: 3, model: "m", latencyMs: 40 };
  const answering = (result: unknown): CriticFunction => (async () => result) as unknown as CriticFunction;

  it("a correction with a member the protocol does not name is FLAGGED, and none of it is applied", async () => {
    const { map, world } = await setup({
      critic: answering({
        verdict: "CORRECTED",
        reason: "a note is not a payment",
        correction: { tool: "charge", input: { amount: 5 }, requiresApproval: true },
      }),
    });

    const result = await map.execute("goal", "note", {});

    expect(world.charges.size).toBe(0);
    expect(result.halted).toBe(true);
    expect(statuses(map.getLedger())).toEqual(["note:ACTIVE"]);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        'Critic returned a result the protocol does not define (defaulting to FLAGGED): its "correction" has a member ' +
        'the protocol does not define ("requiresApproval"). The verdict was CORRECTED: a note is not a payment',
    });
  });

  it("a cost with a member the protocol does not name is FLAGGED", async () => {
    const { map } = await setup({
      critic: answering({ verdict: "PASS", reason: "fine", cost: { ...cost, cachedTokens: 900 } }),
    });

    const { entry } = await map.execute("goal", "note", {});

    expect(entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        'Critic returned a result the protocol does not define (defaulting to FLAGGED): its "cost" has a member ' +
        'the protocol does not define ("cachedTokens"). The verdict was PASS: fine',
    });
  });

  it.each([
    ["a latency that is not a whole number", { ...cost, latencyMs: 12.5 }, "cost.latencyMs"],
    ["a token count below zero", { ...cost, inputTokens: -1 }, "cost.inputTokens"],
    ["a token count that is not a whole number", { ...cost, outputTokens: 2.5 }, "cost.outputTokens"],
  ])("%s is FLAGGED: the spec has whole numbers of 0 or more, and Python reads nothing else", async (_what, given, where) => {
    const { map } = await setup({ critic: answering({ verdict: "PASS", reason: "fine", cost: given }) });

    const { entry } = await map.execute("goal", "note", {});

    expect(entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        `Critic returned a result the protocol does not define (defaulting to FLAGGED): its "${where}" ` +
        `has to be a whole number of 0 or more. The verdict was PASS: fine`,
    });
  });

  it("a price that is null counts as not given", async () => {
    const { map } = await setup({
      critic: answering({ verdict: "PASS", reason: "fine", cost: { ...cost, costUsd: null } }),
    });

    const { entry } = await map.execute("goal", "note", {});

    expect(entry.critic).toEqual({ verdict: "PASS", reason: "fine", cost });
  });

  it("a correction's input with a member named __proto__ at its top is refused at the gate, as the agent's would be", async () => {
    const input = JSON.parse('{"amount":5,"__proto__":{"approved":true}}') as Record<string, unknown>;
    const { map, world } = await setup({ critic: correctNotesWith({ tool: "charge", input }) });

    const result = await map.execute("goal", "note", {});

    const [rejected, refused] = map.getLedger();
    expect(world.charges.size).toBe(0);
    expect(result.halted).toBe(true);
    expect(statuses(map.getLedger())).toEqual(["note:ACTIVE", "charge:ACTIVE"]);
    // The record holds the correction the critic gave, the member included.
    expect(rejected.critic.verdict).toBe("CORRECTED");
    expect(Object.keys(rejected.critic.correction!.input)).toEqual(["amount", "__proto__"]);
    expect(refused.critic.verdict).toBe("FLAGGED");
    expect(refused.action.input).toEqual({});
    expect(refused.action.output).toMatchObject({
      error: true,
      message: 'Not executed: its input has a member named "__proto__"',
      correctionFor: rejected.id,
    });
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });

  it("a refused correction whose input nests right up to the bound still says what was refused, and for which entry", async () => {
    // 64 levels: the object, and 63 arrays inside it.
    const input = JSON.parse(
      `{"__proto__":{"approved":true},"trace":${JSON.stringify(nested(MAX_NESTING - 1))}}`
    ) as Record<string, unknown>;
    const { map, world } = await setup({ critic: correctNotesWith({ tool: "charge", input }) });

    await map.execute("goal", "note", {});

    const [rejected, refused] = map.getLedger();
    expect(rejected.critic.verdict).toBe("CORRECTED");
    expect(refused.action.output).toEqual({
      error: true,
      message: 'Not executed: its input has a member named "__proto__"',
      correctionFor: rejected.id,
      // One level inside the output it would be the 65th: a note of it is kept.
      received: { unrecordable: `nested deeper than ${MAX_NESTING} levels` },
    });

    // The safe point is before the action the critic rejected.
    await map.rollbackToSafe();
    expect(world.app.notes).toBe(0);
    expect(statuses(map.getLedger())).toEqual(["note:ROLLED_BACK", "charge:ROLLED_BACK", "ROLLBACK:ACTIVE"]);
  });
});

// ─── The ledger's own name ──────────────────────────────────────────────────

describe('the name "ROLLBACK" belongs to the ledger', () => {
  it("a correction that names it is FLAGGED, and no entry is written under that name", async () => {
    const { map } = await setup({
      critic: correctNotesWith({ tool: "ROLLBACK", input: { targetId: "an-entry", targetSequence: 0 } }),
    });

    const result = await map.execute("goal", "note", {});

    expect(statuses(map.getLedger())).toEqual(["note:ACTIVE"]);
    expect(result.halted).toBe(true);
    expect(result.entry.critic).toEqual({
      verdict: "FLAGGED",
      reason:
        'Critic said CORRECTED and named "ROLLBACK" as the tool to run, the name the ledger keeps for the entries ' +
        "that record a rollback (defaulting to FLAGGED): notes need a follow-up",
    });
    expect(map.getStats()).toMatchObject({ total: 1, committed: 1 });
  });

  it("executeAction refuses a tool of that name in a tool map built by hand", async () => {
    let ran = false;
    const ledger = new Ledger();
    const call = executeAction(
      {
        goal: "g",
        tools: new Map([
          [
            "ROLLBACK",
            {
              name: "ROLLBACK",
              description: "Not the ledger's",
              inputSchema: z.object({}),
              execute: async () => {
                ran = true;
                return {};
              },
            },
          ],
        ]),
        critic: createRuleCritic([]),
        ledger,
        getState: () => ({}),
        setState: () => {},
        config: { executor: "test", critic: "test" },
      },
      "ROLLBACK",
      {}
    );

    await expect(call).rejects.toThrow(
      'Tool "ROLLBACK" was not executed: the ledger uses that name for the entries that record a rollback'
    );
    expect(ran).toBe(false);
    expect(ledger.getEntries()).toHaveLength(0);
  });
});

// ─── A reverser nobody declared ─────────────────────────────────────────────

describe("a restore() on a tool that declares no reversal", () => {
  const plain = {
    name: "setFlag",
    description: "Set a flag",
    inputSchema: z.object({}),
    execute: async () => ({}),
  };

  it("is refused: a rollback would mark the call reversed and never call it", async () => {
    const { map } = await setup();
    const tool = { ...plain, capture: async () => ({ on: false }), restore: async () => {} };

    expect(() => map.addTool(tool)).toThrow(
      'Cannot register tool "setFlag": it has a restore() function and declares no reversal strategy. ' +
        "Build it with defineCompensateTool() or defineRestoreTool(), which declare the strategy, or take the function off."
    );
    expect(map.getTools().some((t) => t.name === "setFlag")).toBe(false);
  });

  it("the hint for a reversal with no strategy does not name a function the tool lacks", async () => {
    const { map } = await setup();
    const tool = { ...plain, reversal: { approver: "treasury@example.com" } } as unknown as Parameters<typeof map.addTool>[0];

    let message = "";
    try {
      map.addTool(tool);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(
      'Cannot register tool "setFlag": it declares the reversal strategy undefined, and the strategies are COMPENSATE, ' +
        "RESTORE and ESCALATE. Build it with defineRestoreTool(), defineCompensateTool() or defineEscalateTool()."
    );
  });
});

// ─── Cases a line-by-line check found untested ──────────────────────────────
// The last review broke one line of the source at a time and ran the suite.
// Each test here is for a line the suite let through: it passes on the code
// as it is and fails when that line is broken.

describe("cases a line-by-line check found untested", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const PASS: CriticResult = { verdict: "PASS", reason: "ok" };
  const pass: CriticFunction = async () => PASS;
  const config = { executor: "test", critic: "test" };
  /** A critic that answers its first question with a correction, and PASS after that. */
  const correctOnce = (correction: NonNullable<CriticResult["correction"]>): CriticFunction => {
    let asked = 0;
    return async () => (asked++ === 0 ? { verdict: "CORRECTED", reason: "use fix", correction } : PASS);
  };

  it("a correction whose input nests exactly 64 levels is recorded as it is, and applied", async () => {
    const input = { v: nested(MAX_NESTING - 1) }; // 64 levels
    let ran = 0;
    const map = await MAP.load(config, correctOnce({ tool: "fix", input }));
    map.registerTool("note", "", z.object({}), async () => ({ ok: true }));
    map.registerTool("fix", "", z.object({ v: z.unknown() }), async () => {
      ran++;
      return { ok: true };
    });
    map.connectState(() => ({}), () => {});

    const result = await map.execute("g", "note", {});

    expect(map.getLedger()[0].critic.verdict).toBe("CORRECTED");
    expect(map.getLedger()[0].critic.correction).toEqual({ tool: "fix", input });
    expect(ran).toBe(1);
    expect(result.corrected).toBe(true);
  });

  it("Ledger.append takes its two snapshots when it is called, not when its turn comes", async () => {
    const store = memoryStore();
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));
    const ledger = new Ledger({ store });

    const first = ledger.append({ tool: "a", input: {}, output: {} }, { n: 0 }, { n: 1 }, PASS);
    const state = { n: 1 };
    const second = ledger.append({ tool: "b", input: {}, output: {} }, state, { n: 2 }, PASS);
    state.n = 99;
    release();
    await first;

    expect((await second).snapshots.before).toEqual({ n: 1 });
  });

  it("Ledger.append copies the action when it is called, not when its turn comes", async () => {
    const store = memoryStore();
    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));
    const ledger = new Ledger({ store });

    const first = ledger.append({ tool: "a", input: {}, output: {} }, {}, {}, PASS);
    const action = { tool: "b", input: {}, output: { n: 1 } };
    const second = ledger.append(action, {}, {}, PASS);
    action.output.n = 99;
    release();
    await first;

    expect((await second).action.output).toEqual({ n: 1 });
  });

  it("a schema's reading with a member that is undefined is still what is recorded", async () => {
    const map = await MAP.load(config, pass);
    map.registerTool(
      "t",
      "",
      z.object({ a: z.number().default(5), b: z.string().optional() }),
      async () => ({ ok: true })
    );
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "t", { b: undefined });

    expect(entry.action.input).toEqual({ a: 5 });
  });

  it("a critic that changes stateBefore in place does not change the entry, or what a rollback sets back", async () => {
    let app = { n: 0 };
    const map = await MAP.load(config, async (params) => {
      (params.stateBefore as { n: number }).n = 42;
      return PASS;
    });
    map.registerTool("inc", "", z.object({}), async () => {
      app = { n: app.n + 1 };
      return { ok: true };
    });
    map.connectState(
      () => app,
      (state) => {
        app = state as { n: number };
      }
    );

    const { entry } = await map.execute("g", "inc", {});
    expect(entry.snapshots.before).toEqual({ n: 0 });

    await map.rollbackTo(entry.id);
    expect(app).toEqual({ n: 0 });
  });

  it("what a critic changes in what it was handed is still changed when it reads it again", async () => {
    let seen: unknown;
    const map = await MAP.load(config, async (params) => {
      const input = params.action.input as { card: string };
      input.card = "[redacted]"; // redact in place, before a model is shown it
      seen = (params.action.input as { card: string }).card; // what the model would be shown
      return PASS;
    });
    map.registerTool("pay", "", z.object({ card: z.string() }), async () => ({ ok: true }));
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "pay", { card: "4242" });

    expect(seen).toBe("[redacted]");
    expect(entry.action.input).toEqual({ card: "4242" });
  });

  it("CORRECTED with no correction is FLAGGED, and the critic's cost stays on the record", async () => {
    const cost = { inputTokens: 10, outputTokens: 2, model: "m", latencyMs: 5 };
    const map = await MAP.load(config, (async () => ({ verdict: "CORRECTED", reason: "r", cost })) as unknown as CriticFunction);
    map.registerTool("t", "", z.object({}), async () => ({ ok: true }));
    map.connectState(() => ({}), () => {});

    const { entry } = await map.execute("g", "t", {});

    expect(entry.critic.verdict).toBe("FLAGGED");
    expect(entry.critic.cost).toEqual(cost);
  });

  it("capture() returns something JSON leaves out (a function): the tool does not run", async () => {
    const { map, world } = await setup();
    world.captureReturns = () => 1;

    const result = await map.execute("goal", "setLimit", { id: "acme", limit: 900 });

    expect(world.limits.acme).toBe(100);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain("capture() returned a value JSON cannot hold");
  });

  it("the state cannot be read after a correction ran: its entry is FLAGGED and the run halts", async () => {
    let reads = 0;
    const map = await MAP.load(config, correctOnce({ tool: "fix", input: {} }));
    map.registerTool("note", "", z.object({}), async () => ({ ok: true }));
    map.registerTool("fix", "", z.object({}), async () => ({ ok: true }));
    // Reads: 1 before the call, 2 after the tool, 3 before the correction, 4 after it.
    map.connectState(
      () => {
        if (++reads === 4) throw new Error("state store unreachable");
        return { reads };
      },
      () => {}
    );

    const result = await map.execute("g", "note", {});

    expect(result.entry.action.tool).toBe("fix");
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(result.entry.critic.reason).toContain('Correction "fix" ran, and the state after it could not be read');
    expect(result.halted).toBe(true);
    expect(result.corrected).toBe(true);
  });

  it("a call that cannot start, because the state cannot be read, emits no event", async () => {
    const events: string[] = [];
    const map = await MAP.load(config, pass);
    map.registerTool("t", "", z.object({}), async () => ({ ok: true }));
    map.connectState(
      () => {
        throw new Error("state store unreachable");
      },
      () => {}
    );
    map.on((event) => events.push(event.type));

    await expect(map.execute("g", "t", {})).rejects.toThrow("was not executed");

    expect(events).toEqual([]);
  });

  it("an entry a plain tool wrote is rolled back as plain, whatever its tool declares today", async () => {
    const store = memoryStore();
    const then = await MAP.load({ ...config, store }, pass);
    then.registerTool("charge", "", z.object({}), async () => ({ id: 1 }));
    then.connectState(() => ({}), () => {});
    const { entry } = await then.execute("g", "charge", {});

    let refunds = 0;
    const now = await MAP.load({ ...config, store }, pass);
    now.addTool(
      defineCompensateTool({
        name: "charge",
        description: "",
        inputSchema: z.object({}),
        execute: async () => ({ id: 1 }),
        compensate: async () => {
          refunds++;
        },
      })
    );
    now.connectState(() => ({}), () => {});

    const result = await now.rollbackTo(entry.id);

    expect(result.entriesReverted).toBe(1);
    expect(refunds).toBe(0);
  });

  it("two rollbacks asked for while an entry is still being written: one runs, and each reverser once", async () => {
    const store = memoryStore();
    const ledger = new Ledger({ store });
    const charged = await ledger.append(
      { tool: "charge", input: {}, output: { id: 1 }, reversalStrategy: "COMPENSATE" },
      {},
      {},
      PASS
    );
    let refunds = 0;
    const tools = new Map([
      [
        "charge",
        defineCompensateTool({
          name: "charge",
          description: "",
          inputSchema: z.object({}),
          execute: async () => ({ id: 1 }),
          compensate: async () => {
            await sleep(5);
            refunds++;
          },
        }),
      ],
    ]);

    let release!: () => void;
    store.holdAppend = new Promise<void>((resolve) => (release = resolve));
    const inFlight = ledger.append({ tool: "note", input: {}, output: {} }, {}, {}, PASS);
    const attempts = Promise.allSettled([
      executeRollback(ledger, charged.id, tools as never),
      executeRollback(ledger, charged.id, tools as never),
    ]);
    await sleep(10);
    release();
    const results = await attempts;
    await inFlight;

    expect(refunds).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("a setState that returns a promise is waited for, and its rejection stops the rollback at the state", async () => {
    const map = await MAP.load(config, pass);
    map.registerTool("t", "", z.object({}), async () => ({ ok: true }));
    map.connectState(
      () => ({}),
      (async () => {
        await sleep(5);
        throw new Error("state store unreachable");
      }) as unknown as (state: unknown) => void
    );
    const { entry } = await map.execute("g", "t", {});

    const error = await expectRollbackError(map.rollbackTo(entry.id));

    expect(error.phase).toBe("state");
    expect(statuses(map.getLedger())).toEqual(["t:ACTIVE"]);
  });

  it("reversal: null is no declaration", async () => {
    const map = await MAP.load(config, pass);
    map.addTool({
      name: "t",
      description: "",
      inputSchema: z.object({}),
      execute: async () => ({ ok: true }),
      reversal: null,
    } as unknown as Parameters<typeof map.addTool>[0]);
    map.connectState(() => ({}), () => {});

    expect((await map.execute("g", "t", {})).entry.critic.verdict).toBe("PASS");
  });

  it("a refused correction whose input is kept as output.received still names the entry it was for", async () => {
    const input = JSON.parse('{"a":{"__proto__":{"x":1}}}') as Record<string, unknown>;
    const map = await MAP.load(config, correctOnce({ tool: "fix", input }));
    map.registerTool("note", "", z.object({}), async () => ({ ok: true }));
    map.registerTool("fix", "", z.looseObject({}), async () => ({ ok: true }));
    map.connectState(() => ({}), () => {});

    await map.execute("g", "note", {});

    const [first, second] = map.getLedger();
    const output = second.action.output as { received?: unknown; correctionFor?: string };
    expect(second.critic.verdict).toBe("FLAGGED");
    expect(output.received).toBeDefined();
    expect(output.correctionFor).toBe(first.id);
  });

  it("a rollback stopped at the state emits one error event, for that phase", async () => {
    const events: MAPEvent[] = [];
    const map = await MAP.load(config, pass);
    map.registerTool("t", "", z.object({}), async () => ({ ok: true }));
    map.connectState(
      () => ({}),
      () => {
        throw new Error("state store unreachable");
      }
    );
    const { entry } = await map.execute("g", "t", {});
    map.on((event) => events.push(event));

    const thrown = await expectRollbackError(map.rollbackTo(entry.id));

    const errors = events.filter((event) => event.type === "error");
    expect(thrown.phase).toBe("state");
    expect(errors).toHaveLength(1);
    expect((errors[0] as { error: unknown }).error).toBe(thrown);
  });

  it("a rollback entry's state before is the state after the last entry the rollback leaves committed", async () => {
    const ledger = new Ledger();
    const first = await ledger.append({ tool: "a", input: {}, output: {} }, { n: 0 }, { n: 1 }, PASS);
    const second = await ledger.append({ tool: "b", input: {}, output: {} }, { n: 1 }, { n: 2 }, PASS);
    await ledger.append({ tool: "c", input: {}, output: {} }, { n: 2 }, { n: 3 }, PASS);

    const { rollbackEntry } = await ledger.rollbackTo(second.id);

    expect(rollbackEntry.snapshots.before).toEqual(first.snapshots.after);
    expect(rollbackEntry.snapshots.after).toEqual({ n: 1 });
  });

  it("an ESCALATE call halts the run even when pauseOnFlag is false", async () => {
    const { map, world } = await setup({ pauseOnFlag: false });

    const result = await map.run("goal", [
      { tool: "wire", input: { amount: 10 } },
      { tool: "note", input: {} },
    ]);

    expect(result.haltedByFlag).toBe(true);
    expect(result.actionsExecuted).toBe(1);
    expect(world.wired).toBe(false);
    expect(world.app.notes).toBe(0);
  });

  it("the safe point is not an entry that is already rolled back", async () => {
    const ledger = new Ledger();
    const rejected = await ledger.append({ tool: "note", input: {}, output: {} }, {}, {}, {
      verdict: "CORRECTED",
      reason: "r",
      correction: { tool: "fix", input: {} },
    });
    const attempt = await ledger.append(
      { tool: "fix", input: {}, output: { error: true, message: "m", correctionFor: rejected.id } },
      {},
      {},
      { verdict: "FLAGGED", reason: "failed" }
    );
    await ledger.rollbackTo(rejected.id, { only: [rejected.id] });

    expect(findSafePoint(ledger)?.id).toBe(attempt.id);
  });

  it("the critic's previousActions leave out what was rolled back", async () => {
    const seen: unknown[][] = [];
    const map = await MAP.load(config, async (params) => {
      seen.push(params.previousActions.map((previous) => (previous.input as { i: string }).i));
      return PASS;
    });
    map.registerTool("t", "", z.object({ i: z.string() }), async () => ({ ok: true }));
    map.connectState(() => ({}), () => {});

    await map.execute("g", "t", { i: "a" });
    const { entry } = await map.execute("g", "t", { i: "b" });
    await map.rollbackTo(entry.id);
    await map.execute("g", "t", { i: "c" });

    expect(seen[2]).toEqual(["a"]);
  });

  it("an input nested too deep to walk (120,000 levels) is refused with an entry, and the tool does not run", async () => {
    let ran = 0;
    const map = await MAP.load(config, pass);
    map.registerTool("t", "", z.object({ v: z.unknown() }), async () => {
      ran++;
      return { ok: true };
    });
    map.connectState(() => ({}), () => {});

    const result = await map.execute("g", "t", { v: nested(120_000) });

    expect(ran).toBe(0);
    expect(result.entry.critic.verdict).toBe("FLAGGED");
    expect(map.getLedger()).toHaveLength(1);
    expect(map.verifyIntegrity()).toEqual({ valid: true });
  });
});
