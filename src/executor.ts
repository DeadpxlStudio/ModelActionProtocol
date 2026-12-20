// =============================================================================
// MAP Executor — Agent harness that wraps tool calls with provenance
//
// This is the core of MAP: a harness that sits between the agent and
// its tools. Every tool call is intercepted, state is snapshotted before
// and after, the critic reviews the result, and everything is logged to
// the cryptographic ledger.
//
// Architecture:
//   - Simple loop: while (agent has tool calls) → execute → critique → log
//   - Tools are schema-driven: registered with Zod schemas
//   - Errors as feedback: critic failures don't crash, they feed back
//   - One call at a time: the calls made on one MAP must not overlap. Each
//     is recorded when its critic answers, and a rollback reverses in the
//     order of the record.
//   - Copies in, copies out: the ledger records copies of what it is given,
//     taken when it is given them, and a critic is handed copies. (An output
//     JSON cannot hold is the exception: see `own`.)
// =============================================================================

import { z } from "zod";
import type {
  MAPTool,
  MAPConfig,
  ActionRecord,
  LedgerEntry,
  MAPEventHandler,
} from "./protocol.js";
import { CriticResult, CriticVerdict } from "./protocol.js";
import { Ledger, recordForm } from "./ledger.js";
import type { CriticFunction } from "./critic.js";
import { reversalGap } from "./tool-builder.js";
import { captureSnapshot, jsonCopy, recordCopy, MAX_NESTING } from "./snapshot.js";
import type { StateSnapshot } from "./snapshot.js";

export interface ExecutorOptions {
  /** The user's goal — what the agent is trying to accomplish */
  goal: string;
  /** Registered tools the agent can call */
  tools: Map<string, MAPTool>;
  /** The critic function (LLM-based or rule-based) */
  critic: CriticFunction;
  /** The ledger to log to */
  ledger: Ledger;
  /** Function that returns the current environment state (for snapshots) */
  getState: () => unknown;
  /** Function that applies a state (for rollback) */
  setState: (state: unknown) => void;
  /** Configuration */
  config: MAPConfig;
}

export interface ExecutionResult {
  /**
   * Whether the run reached the end of its list without a halt. False when a
   * flag halted it, and when `maxActions` cut it short. With
   * `pauseOnFlag: false` a run goes on past a call that was refused or
   * flagged, and this is still true: `flagsRaised` counts those.
   */
  success: boolean;
  /**
   * The final state of the environment: what `getState` returns once the run
   * is over, or `undefined` if it could not be read then.
   */
  finalState: unknown;
  /** Number of actions taken */
  actionsExecuted: number;
  /** Number of corrections made */
  correctionsApplied: number;
  /**
   * Number of actions that need a person: FLAGGED, or rejected by the critic
   * with a correction that was not applied
   */
  flagsRaised: number;
  /** Whether execution was halted by a flag */
  haltedByFlag: boolean;
  /** The entry that caused the halt, if any */
  haltEntry?: string;
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  // Something else was thrown: say what it was, as far as it can be said.
  try {
    const text: unknown = JSON.stringify(error);
    if (typeof text === "string") return text;
  } catch {
    // not something JSON can write
  }
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Whether `value` is plain JSON already, so that a JSON copy of it reads the
 * same as the value itself: plain objects, arrays without holes, strings,
 * booleans, null and finite numbers. A member that is undefined counts as
 * absent. A Date, a Map, a Set, a class instance, a BigInt or a function is
 * not plain JSON, and neither is anything that holds one.
 */
function isJson(value: unknown, enclosing: unknown[] = []): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (enclosing.includes(value)) return false; // a cycle
  enclosing.push(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!(i in value) || !isJson(value[i], enclosing)) return false;
      }
      return true;
    }
    if (!isPlainObject(value)) return false;
    return Object.keys(value).every((key) => value[key] === undefined || isJson(value[key], enclosing));
  } finally {
    enclosing.pop();
  }
}

/** Whether `value` holds a member named "__proto__", at any depth. */
function holdsProto(value: unknown, enclosing: unknown[] = []): boolean {
  if (typeof value !== "object" || value === null || enclosing.includes(value)) return false;
  enclosing.push(value);
  try {
    return Object.keys(value).some(
      (key) => key === "__proto__" || holdsProto((value as Record<string, unknown>)[key], enclosing)
    );
  } finally {
    enclosing.pop();
  }
}

/** `holdsProto`, for a value that may not survive being walked (a getter that throws, nesting too deep). */
function namesProto(value: unknown): boolean {
  try {
    return holdsProto(value);
  } catch {
    return false; // the checks after this one refuse it for what it is
  }
}

/**
 * `value` as the ledger holds it: a copy made of JSON and nothing else.
 * Undefined when the value is not a JSON object, or the ledger does not
 * record it as it is (a number that is not finite, a BigInt, a cycle,
 * nesting deeper than 64 levels).
 */
function jsonForm(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const copy: unknown = recordCopy(value); // throws on what the ledger does not record
    return isPlainObject(copy) ? copy : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A copy of `value` that is MAP's own, taken now: what is done to the
 * original afterwards does not reach the record. A value JSON cannot hold (a
 * number that is not finite, a BigInt, a cycle) is handed back as it is: no
 * copy of it can be made. The entry that holds it is then written in reduced
 * form, from the value as it is when the entry is written, and says so (see
 * `record`).
 */
function own<T>(value: T): T {
  try {
    return jsonCopy(value);
  } catch {
    return value;
  }
}

// ─── The connected state ────────────────────────────────────────────────────

/** What stands in for a state that could not be read at all. */
const UNREADABLE = "[unreadable]";

/** The connected state, captured when it was read. */
interface StateRead {
  snapshot: StateSnapshot;
  /** Set when the snapshot is not the state as it was */
  problem?: {
    /** Why not. Completes "the state ..." */
    why: string;
    /** What the snapshot holds in its place. Completes "its snapshot is ..." */
    standIn: string;
  };
}

/** `read.problem` as the end of a sentence that starts "the state after it ". */
const stateNote = (read: StateRead): string =>
  read.problem === undefined ? "" : `${read.problem.why}; its snapshot is ${read.problem.standIn}`;

/**
 * Capture the connected state before a tool call. If it cannot be read or
 * recorded, the call does not happen: a rollback sets the state back to this
 * snapshot, and MAP does not run a tool from a state it has no snapshot of.
 * The snapshot is the state as JSON writes it (see `captureSnapshot`): a
 * number that is not finite is recorded as null, and nothing says so.
 *
 * This refusal leaves no entry: an entry holds the state before it, and
 * there is none to hold. Nothing has run. (A call that names a tool nobody
 * registered throws before this, and leaves no entry either.)
 */
function captureBefore(getState: () => unknown, toolName: string): StateSnapshot {
  try {
    return captureSnapshot(getState());
  } catch (error) {
    throw new Error(
      `Tool "${toolName}" was not executed: the connected state could not be recorded (${messageOf(error)})`,
      { cause: error }
    );
  }
}

/**
 * Capture the connected state once a tool has run. This does not fail: the
 * tool has run, and there has to be an entry for it.
 *
 * A state that cannot be read (`getState` threw) is recorded as the string
 * "[unreadable]". One that cannot be recorded as it is (it holds a BigInt or
 * a cycle, or nests too deep) is recorded in reduced form. Either way `problem` says so, and
 * the entry that holds the snapshot is FLAGGED. A rollback never writes this
 * snapshot back: it sets the state to what it was before an entry.
 */
function captureAfter(getState: () => unknown): StateRead {
  let state: unknown;
  try {
    state = getState();
  } catch (error) {
    return {
      snapshot: captureSnapshot(UNREADABLE),
      problem: { why: `could not be read (${messageOf(error)})`, standIn: `the string "${UNREADABLE}"` },
    };
  }
  try {
    return { snapshot: captureSnapshot(state) };
  } catch (error) {
    return {
      snapshot: captureSnapshot(reducedToJson(state)),
      problem: { why: `could not be recorded as it was (${messageOf(error)})`, standIn: "in reduced form" },
    };
  }
}

// ─── Recording ──────────────────────────────────────────────────────────────

/** Why the ledger does not record this action and verdict as they are, if it does not. */
function unrecordable(action: ActionRecord, critic: CriticResult): string | undefined {
  try {
    recordForm(action, critic);
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
}

/**
 * A value reduced to JSON: what is left of it when the ledger does not
 * record it as given. A number that is not finite becomes null (as
 * JSON.stringify writes it), a BigInt its digits, and a reference back to a
 * value that encloses it the string "[cycle]". A value the ledger does not
 * record even so (one nested deeper than 64 levels) becomes
 * `{ unrecordable: why }`.
 *
 * What comes back can always be recorded.
 */
function reducedToJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  const enclosing: unknown[] = [];
  try {
    const text = JSON.stringify(value, function (this: unknown, _key: string, item: unknown) {
      if (typeof item === "bigint") return item.toString();
      if (typeof item !== "object" || item === null) return item;
      // `this` is the value that holds `item`
      while (enclosing.length > 0 && enclosing[enclosing.length - 1] !== this) enclosing.pop();
      if (enclosing.includes(item)) return "[cycle]";
      enclosing.push(item);
      return item;
    });
    return recordCopy(text === undefined ? null : JSON.parse(text));
  } catch (error) {
    return { unrecordable: messageOf(error) };
  }
}

/**
 * What was sent, as a refusal's `output.received` can keep it. It sits one
 * level inside the output, so a value nested right up to the bound would
 * make the output too deep, and the whole of it would be reduced to a note:
 * the error, the message and the link to the rejected entry gone. The note
 * then stands for what was sent, and for nothing else.
 */
function receivedForm(sent: unknown): unknown {
  const alone = reducedToJson({ received: sent }) as Record<string, unknown>;
  return "received" in alone || !("unrecordable" in alone) ? sent : alone;
}

/**
 * Append an entry. Every entry the executor writes goes through here.
 *
 * By the time most entries are written the tool has run, and the entry has
 * to exist whatever the tool returned. If the ledger does not record a value
 * as it was given (NaN, Infinity, a BigInt, a cycle, nesting deeper than 64
 * levels), the entry is written with
 * its values reduced to JSON and FLAGGED, and says so. `reduced` tells the
 * caller, who then stops: the record is no longer exact, and a person has to
 * look.
 *
 * The two states were captured when they were read (see `captureBefore` and
 * `captureAfter`), so they are already something the ledger can hold.
 *
 * An error from the store is not caught: the ledger built the entry and the
 * store refused it.
 */
async function record(
  ledger: Ledger,
  action: ActionRecord,
  before: StateSnapshot,
  after: StateSnapshot,
  critic: CriticResult
): Promise<{ entry: LedgerEntry; reduced: boolean }> {
  try {
    return { entry: await ledger.appendCaptured(action, before, after, critic), reduced: false };
  } catch (error) {
    const problem = unrecordable(action, critic);
    if (problem === undefined) throw error;

    const reduced: ActionRecord = {
      ...action,
      input: reducedToJson(action.input) as ActionRecord["input"],
      output: reducedToJson(action.output),
      capturedState: reducedToJson(action.capturedState),
    };
    const entry = await ledger.appendCaptured(reduced, before, after, {
      verdict: "FLAGGED",
      reason:
        `Recorded in reduced form: the ledger could not hash this action as it was given (${problem}). ` +
        `A number that is not finite is written as null, a BigInt as its digits, a reference back to an enclosing value as "[cycle]", ` +
        `and a value nested deeper than ${MAX_NESTING} levels as a note of that. ` +
        `The verdict before that was ${String(critic.verdict)}: ${String(reducedToJson(critic.reason))}`,
    });
    return { entry, reduced: true };
  }
}

// ─── The critic ─────────────────────────────────────────────────────────────

/**
 * What the critic is handed: JSON copies, made as it reads them. A critic
 * may do what it likes with them (redact them in place before a model sees
 * them, say), and the ledger's own records are not touched. It reads what
 * the ledger holds: a Date as a string, a Map as an empty object.
 *
 * One exception: an output JSON cannot hold is handed over as the tool's own
 * object (see `own`).
 */
function forCritic(
  goal: string,
  action: ActionRecord,
  before: StateSnapshot,
  after: StateSnapshot,
  previous: ActionRecord[]
): Parameters<CriticFunction>[0] {
  const once = <T>(make: () => T) => {
    let made: { value: T } | undefined;
    return () => (made ??= { value: make() }).value;
  };
  const theAction = once(() => ({ tool: action.tool, input: own(action.input), output: own(action.output) }));
  const stateBefore = once(() => own(before.serialized));
  const stateAfter = once(() => own(after.serialized));
  const previousActions = once(() => own(previous));
  return {
    goal,
    get action() {
      return theAction();
    },
    get stateBefore() {
      return stateBefore();
    },
    get stateAfter() {
      return stateAfter();
    },
    get previousActions() {
      return previousActions();
    },
  };
}

/**
 * A critic's result as MAP writes it: the protocol's CriticResult to the
 * letter (spec §4.2 and §4.3). The token counts and the latency are whole
 * numbers of 0 or more, and a correction and a cost have the members the
 * protocol names and no others. The schema in protocol.ts is the one entries
 * are read with, and it is looser on purpose: a ledger an earlier version
 * wrote still loads.
 */
const WrittenCriticResult = z.object({
  verdict: CriticVerdict,
  reason: z.string(),
  correction: z.strictObject({ tool: z.string(), input: z.record(z.string(), z.unknown()) }).optional(),
  cost: z
    .strictObject({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      model: z.string(),
      latencyMs: z.number().int().nonnegative(),
      costUsd: z.number().optional(),
    })
    .optional(),
});

/** The members of a cost that are counts: whole numbers of 0 or more (spec §4.2). */
const COUNTS = ["cost.inputTokens", "cost.outputTokens", "cost.latencyMs"];

/**
 * Ask the critic, and settle what it said. Fail closed, for every critic:
 *
 *   - a critic that throws has not approved anything: FLAGGED;
 *   - so has one that returns something other than a verdict;
 *   - CORRECTED with no correction to apply leaves the rejected action
 *     standing with nothing to put in its place: FLAGGED. So does a
 *     correction that names "ROLLBACK", the name of the ledger's own entries;
 *   - so does a result that is not the shape the protocol defines (spec
 *     §4.2 and §4.3): a `cost` with members missing, a latency that is not a
 *     whole number, a correction or a cost with a member the protocol does
 *     not name. Another implementation could not read such an entry back,
 *     and a correction MAP understood in part is not one to apply.
 *
 * Four members are read: `verdict`, `reason`, `correction` and `cost`, each
 * once. Anything else on the result itself is left behind: the entry holds
 * the protocol's CriticResult and nothing more. A `correction`, a `cost` or a
 * `cost.costUsd` that is null counts as not given.
 *
 * A correction's input is handed on as the critic gave it, for the gate to
 * check as it checks any input.
 *
 * The two LLM critics already do this for a model's reply. Here it holds
 * for a hand-written critic too.
 */
async function review(
  critic: CriticFunction,
  params: Parameters<CriticFunction>[0]
): Promise<CriticResult> {
  let result: unknown;
  try {
    result = await critic(params);
  } catch (error) {
    return { verdict: "FLAGGED", reason: `Critic failed (defaulting to FLAGGED): ${messageOf(error)}` };
  }

  const notAVerdict: CriticResult = {
    verdict: "FLAGGED",
    reason: "Critic returned something that is not a verdict (defaulting to FLAGGED)",
  };
  try {
    if (typeof result !== "object" || result === null) return notAVerdict;
    const { verdict, reason, correction, cost } = result as Record<string, unknown>;
    const read = CriticVerdict.safeParse(verdict);
    if (!read.success || typeof reason !== "string") return notAVerdict;

    const said: Record<string, unknown> = { verdict: read.data, reason };
    if (correction !== undefined && correction !== null) said.correction = correction;
    if (cost !== undefined && cost !== null) {
      said.cost = cost;
      if (isPlainObject(cost) && cost.costUsd === null) {
        // A price that is null counts as not given, as a cost that is null does.
        const priced = { ...cost };
        delete priced.costUsd;
        said.cost = priced;
      }
    }

    if (read.data === "CORRECTED") {
      const proposed = said.correction as { tool?: unknown; input?: unknown } | undefined;
      const usable =
        typeof proposed === "object" && typeof proposed.tool === "string" && isPlainObject(proposed.input);
      const why = !usable
        ? "gave no correction"
        : proposed.tool === "ROLLBACK"
          ? `named "ROLLBACK" as the tool to run, the name the ledger keeps for the entries that record a rollback`
          : undefined;
      if (why !== undefined) {
        const flagged = {
          verdict: "FLAGGED" as const,
          reason: `Critic said CORRECTED and ${why} (defaulting to FLAGGED): ${reason}`,
        };
        const withCost = WrittenCriticResult.safeParse({ ...flagged, cost: said.cost });
        return withCost.success ? withCost.data : flagged;
      }
    }

    const conforming = WrittenCriticResult.safeParse(said);
    if (conforming.success) {
      const written: CriticResult = conforming.data;
      const given: unknown = (said.correction as { input?: unknown } | undefined)?.input;
      if (written.correction !== undefined && isPlainObject(given)) {
        // The input as the critic gave it, not the schema's copy of it: the
        // copy leaves out a member named "__proto__", and the gate, which
        // refuses an input that has one, has to see it.
        written.correction = { tool: written.correction.tool, input: given };
      }
      return written;
    }
    const issue = conforming.error.issues[0];
    const where = issue?.path.map(String).join(".") || "result";
    let at: unknown = said;
    for (const key of issue?.path ?? []) at = (at as Record<PropertyKey, unknown> | undefined)?.[key];
    const wrong =
      issue?.code === "unrecognized_keys"
        ? `has a member the protocol does not define (${issue.keys.map((key) => JSON.stringify(key)).join(", ")})`
        : COUNTS.includes(where) && typeof at === "number"
          ? "has to be a whole number of 0 or more"
          : "is missing or of the wrong type";
    return {
      verdict: "FLAGGED",
      reason:
        `Critic returned a result the protocol does not define (defaulting to FLAGGED): ` +
        `its "${where}" ${wrong}. The verdict was ${read.data}: ${reason}`,
    };
  } catch {
    return notAVerdict;
  }
}

// ─── The gate ───────────────────────────────────────────────────────────────

type Gate =
  | {
      run: true;
      /** What the tool's schema made of the input: what `capture` and `execute` receive */
      input: unknown;
      /** What the ledger records as the input */
      recorded: Record<string, unknown>;
      capturedState: unknown;
    }
  | { run: false; entry: LedgerEntry; halted: boolean };

/**
 * The checks every tool call passes before it runs. A correction issued by
 * the critic is a tool call too and passes the same checks; `correctionFor`
 * is then the id of the entry it was meant to fix.
 *
 *   Reversal — a tool that declares RESTORE or COMPENSATE without the
 *              functions to carry it out does not run.
 *   Input    — an input with a member named "__proto__", at any depth, is
 *              refused before the schema reads it (see below). The rest is
 *              validated against the tool's schema. Nothing after this
 *              point (`capture`, `execute`, a person asked to approve) sees
 *              input the schema rejects.
 *   Record   — the input has to be something the ledger can hold: a JSON
 *              object. A call MAP could not record does not run.
 *   ESCALATE — the tool does not run. A FLAGGED "pending" entry is logged
 *              and execution halts.
 *   RESTORE  — `capture()` runs, on the validated input. If it throws,
 *              returns `undefined`, or returns a value the ledger cannot
 *              hold or JSON would change (a Date, a Map, a class
 *              instance), the tool does not run: MAP refuses a write it
 *              could not undo. What it returns is copied as JSON there and
 *              then, and that copy is what `restore()` is given: a capture
 *              that hands back the record itself does not end up holding
 *              what the tool wrote.
 *
 * Every refusal is logged as a FLAGGED entry that says why. A refused
 * correction also names the entry it was for (`output.correctionFor`), so
 * that a rollback to the safe point still reaches the action the critic
 * rejected.
 *
 * What the ledger records as the input is what the tool ran with: the input
 * as its schema read it, defaults filled in and unknown keys dropped, copied
 * as JSON before the tool runs (after `capture()`, which is handed the same
 * object and may change it). On rollback `compensate` is given that
 * record and nothing is read through the schema again, so that a schema
 * which draws an id, reads the clock, or has changed since cannot hand
 * `compensate` something `execute` never saw.
 *
 * The record is the schema's reading only when that reading is plain JSON.
 * When JSON would change it (the schema made a Date, a Set or a BigInt of
 * something), the record keeps the input as it was sent, and that is what
 * `compensate` is given. And an entry for input the schema rejected records
 * the input as it was sent. If that is not a JSON object, or it has a
 * member named "__proto__", the entry's input is `{}` and what was sent is
 * kept as `output.received` (a note of it, if it nests too deep to keep).
 *
 * Why "__proto__" is refused: tool input is written by a model. JSON.parse
 * makes "__proto__" an ordinary member, and a schema that keeps unknown keys
 * (Zod's `looseObject` and `passthrough`) then makes its value the prototype
 * of the object the tool receives. One call could set `input.approved`
 * without sending it. The two LLM critics refuse a correction with such a
 * member for the same reason.
 */
async function beforeExecute(
  options: ExecutorOptions,
  tool: MAPTool,
  toolName: string,
  input: Record<string, unknown>,
  stateBefore: StateSnapshot,
  correctionFor?: string
): Promise<Gate> {
  const { ledger, config } = options;
  const what = correctionFor === undefined ? "Action" : "Correction";
  const link = correctionFor === undefined ? {} : { correctionFor };

  const refuse = async (message: string, reason: string): Promise<Gate> => {
    // On the wire `input` is a JSON object (spec §4.6), and a store reads
    // nothing else back. Anything else that was sent goes beside an empty
    // input, as `output.received`.
    const sent: unknown = input;
    const isObject = isPlainObject(reducedToJson(sent)) && !namesProto(sent);
    const received = isObject || sent === undefined ? {} : { received: receivedForm(sent) };
    const { entry } = await record(
      ledger,
      { tool: toolName, input: isObject ? input : {}, output: { error: true, message, ...link, ...received } },
      stateBefore,
      stateBefore,
      { verdict: "FLAGGED", reason }
    );
    return { run: false, entry, halted: config.pauseOnFlag ?? true };
  };

  const gap = reversalGap(tool);
  if (gap !== undefined) {
    return refuse(
      `Not executed: ${gap}`,
      `${what} "${toolName}" was not executed: ${gap}, so it could not be rolled back`
    );
  }

  if (namesProto(input)) {
    const why = `its input has a member named "__proto__"`;
    return refuse(`Not executed: ${why}`, `${what} "${toolName}" was not executed: ${why}`);
  }

  let parsed: unknown;
  try {
    parsed = tool.inputSchema.parse(input);
  } catch (error) {
    const message = messageOf(error);
    return refuse(message, `${what === "Action" ? "Tool" : "Correction"} execution failed: ${message}`);
  }
  // On the wire `input` is a JSON object (spec §4.6): the schema's reading
  // when that is plain JSON, otherwise the input as it was sent.
  const recordOf = (): Record<string, unknown> | undefined => {
    let plain = false;
    try {
      plain = isJson(parsed);
    } catch {
      // nesting too deep to walk: not something to record as it is
    }
    return (plain ? jsonForm(parsed) : undefined) ?? jsonForm(input);
  };
  const recorded = recordOf();
  if (recorded === undefined) {
    const why = isPlainObject(reducedToJson(input))
      ? `its input holds a value the ledger cannot record (a number that is not finite, a BigInt, a cycle, or nesting deeper than ${MAX_NESTING} levels)`
      : "its input is not a JSON object";
    return refuse(`Not executed: ${why}`, `${what} "${toolName}" was not executed: ${why}`);
  }

  if (tool.reversal?.strategy === "ESCALATE") {
    const { entry } = await record(
      ledger,
      {
        tool: toolName,
        input: recorded,
        output: { pending: true, reason: "ESCALATE: awaiting human approval", ...link },
        reversalStrategy: "ESCALATE",
      },
      stateBefore,
      stateBefore,
      {
        verdict: "FLAGGED",
        reason: `${what} "${toolName}" requires human approval (ESCALATE strategy)`,
      }
    );
    return { run: false, entry, halted: true };
  }

  if (tool.reversal?.strategy !== "RESTORE") {
    return { run: true, input: parsed, recorded, capturedState: undefined };
  }

  let capturedState: unknown;
  let failure: string | undefined;
  try {
    const capture = (tool as unknown as { capture: (input: unknown) => unknown }).capture;
    capturedState = await capture.call(tool, parsed);
    if (capturedState === undefined) {
      failure = "capture() returned undefined; return null when there is no prior state";
    }
  } catch (error) {
    failure = messageOf(error);
  }
  if (failure === undefined) {
    try {
      // A copy, taken before the tool runs. A capture that returns the
      // record itself would otherwise hold whatever the tool wrote to it,
      // and a rollback would "restore" the new value. It is also what
      // restore() is given after a restart: what the ledger stored.
      const copy: unknown = recordCopy(capturedState);
      if (copy === undefined) {
        failure = "capture() returned a value JSON cannot hold";
      } else if (!isJson(capturedState)) {
        // restore() is given the copy. If JSON changed the value on the way
        // (a Map comes out as an empty object), restore() would put back
        // something that was never there, and the rollback would report
        // success.
        failure =
          "capture() returned a value JSON would change (a Date, a Map, a Set, a class instance): " +
          "restore() would be given something else. Return plain JSON";
      } else {
        capturedState = copy;
      }
    } catch (error) {
      failure = `capture() returned a value the ledger cannot record (${messageOf(error)})`;
    }
  }
  if (failure === undefined) {
    // capture() was handed the input and may have changed it, and execute()
    // is handed the same object: the record is of what execute() is given.
    const ranWith = recordOf();
    if (ranWith !== undefined) {
      return { run: true, input: parsed, recorded: ranWith, capturedState };
    }
    failure = "capture() changed the input into something the ledger cannot record";
  }

  return refuse(
    `RESTORE capture failed: ${failure}`,
    `${what} "${toolName}" was not executed: its prior state could not be captured, so it could not be rolled back (${failure})`
  );
}

/**
 * What a rollback needs to reverse a call that threw.
 *
 * A tool that threw may have written before it threw. For a RESTORE tool
 * the state captured before the call is kept, so a rollback puts it back.
 * Nothing is kept for a COMPENSATE tool: `compensate` takes the call's
 * output, and a call that threw has none. Its FLAGGED entry is the record
 * that someone has to look.
 */
function reversalOfFailedCall(tool: MAPTool, capturedState: unknown): Partial<ActionRecord> {
  return tool.reversal?.strategy === "RESTORE" ? { reversalStrategy: "RESTORE", capturedState } : {};
}

/**
 * Execute a single tool call through the MAP harness.
 *
 * 1. Capture the state before. If it cannot be recorded, nothing runs and
 *    this throws
 * 2. Gate: the input is validated here; ESCALATE halts here; RESTORE
 *    captures external state here
 * 3. Execute the tool
 * 4. Capture the state after
 * 5. Run the critic
 * 6. Log the call to the ledger
 * 7. If CORRECTED and autoCorrect → run the correction through the same
 *    gate and log it. If CORRECTED and the correction is not applied → halt
 * 8. Return the entry
 *
 * Once the tool has run, an entry is written for it whatever happens next:
 * a critic that throws, a state that can no longer be read, and a value the
 * ledger cannot hash all end in a FLAGGED entry (see `review`,
 * `captureAfter` and `record`). The one thing that can still stop it is the
 * store refusing the write.
 *
 * This function is the atomic unit of MAP. Everything else builds on it.
 * Calls on one ledger must not overlap: each is recorded when its critic
 * answers, which need not be the order the tools ran in.
 */
export async function executeAction(
  options: ExecutorOptions,
  toolName: string,
  input: Record<string, unknown>
): Promise<{
  entry: Awaited<ReturnType<Ledger["append"]>>;
  halted: boolean;
  corrected: boolean;
}> {
  const { tools, critic, ledger, getState, config, goal } = options;
  const pause = config.pauseOnFlag ?? true;

  // "ROLLBACK" names the ledger's own entries, the ones that record a
  // rollback. MAP refuses to register a tool under it; a tool map built by
  // hand is refused here. No entry is written: it would bear that name.
  if (toolName === "ROLLBACK") {
    throw new Error(
      `Tool "ROLLBACK" was not executed: the ledger uses that name for the entries that record a rollback`
    );
  }

  const tool = tools.get(toolName);
  if (!tool) {
    throw new Error(`Tool "${toolName}" not registered with MAP`);
  }

  // 1. Capture the state before. A state MAP cannot record stops the call
  //    here, before anything has run.
  const before = captureBefore(getState, toolName);

  // Emit action start
  ledger.emit({ type: "action:start", tool: toolName, input });

  // 1b. Gate — the input is validated; ESCALATE halts before execution;
  //     RESTORE captures external state before mutation and refuses to run
  //     if it cannot
  const gate = await beforeExecute(options, tool, toolName, input, before);
  if (!gate.run) {
    return { entry: gate.entry, halted: gate.halted, corrected: false };
  }

  // 2. Execute the tool. What it returns is copied as it returns: a tool may
  //    hand back a record it goes on changing.
  let output: unknown;
  let failure: string | undefined;
  try {
    output = own(await tool.execute(gate.input));
  } catch (error) {
    failure = messageOf(error);
    output = { error: true, message: failure };
  }

  // 3. Capture the state after. From here on there is an entry.
  const after = captureAfter(getState);

  // 3b. If the tool itself errored, flag it without running the critic
  if (failure !== undefined) {
    const { entry } = await record(
      ledger,
      { tool: toolName, input: gate.recorded, output, ...reversalOfFailedCall(tool, gate.capturedState) },
      before,
      after.snapshot,
      {
        verdict: "FLAGGED",
        reason:
          `Tool execution failed: ${failure}` +
          (after.problem === undefined ? "" : `. The state after it ${stateNote(after)}`),
      }
    );
    return { entry, halted: pause, corrected: false };
  }

  // What rollback needs to reverse the call goes on the record with it
  const action: ActionRecord = {
    tool: toolName,
    input: gate.recorded,
    output,
    reversalStrategy: tool.reversal?.strategy,
    capturedState: gate.capturedState,
  };

  // 3c. The tool ran and the state after it is not on record as it was.
  //     Nobody can review what cannot be seen: flag it, without the critic.
  if (after.problem !== undefined) {
    const { entry } = await record(ledger, action, before, after.snapshot, {
      verdict: "FLAGGED",
      reason: `Action "${toolName}" ran, and the state after it ${stateNote(after)}`,
    });
    return { entry, halted: pause, corrected: false };
  }

  // 4. Run the critic, on copies
  const previousActions = ledger
    .getCommittedEntries()
    .filter((e) => e.action.tool !== "ROLLBACK")
    .map((e) => e.action);

  const criticResult = await review(critic, forCritic(goal, action, before, after.snapshot, previousActions));

  // 5. Log the call
  const { entry, reduced } = await record(ledger, action, before, after.snapshot, criticResult);
  if (reduced) {
    return { entry, halted: pause, corrected: false };
  }

  if (criticResult.verdict !== "CORRECTED" || !criticResult.correction) {
    return { entry, halted: criticResult.verdict === "FLAGGED" && pause, corrected: false };
  }

  // 6. CORRECTED. The entry above is the action the critic rejected.
  if (!(config.autoCorrect ?? true)) {
    // MAP was told not to apply corrections, so the rejected action stands,
    // unfixed. That needs a person as much as a flag does.
    ledger.emit({ type: "flagged", entry });
    return { entry, halted: pause, corrected: false };
  }

  const correctionName = criticResult.correction.tool;
  const correctionInput = criticResult.correction.input;
  const correctionTool = tools.get(correctionName);

  // The state the correction starts from. If it cannot be read or recorded
  // now, the correction does not run, as for any call; the entry that says
  // so repeats the last state MAP captured.
  const start = captureAfter(getState);
  const correctionBefore = start.problem === undefined ? start.snapshot : after.snapshot;

  // A correction that cannot be applied leaves the rejected action in
  // effect. Log why, flagged, and name the entry it was for.
  const correctionFailed = async (
    message: string,
    attempted: Record<string, unknown>,
    reversal: Partial<ActionRecord> = {},
    reason = `Correction execution failed: ${message}`
  ) => {
    const end: StateRead = start.problem === undefined ? captureAfter(getState) : { snapshot: correctionBefore };
    const failed = await record(
      ledger,
      {
        tool: correctionName,
        input: attempted,
        output: { error: true, message, correctionFor: entry.id },
        ...reversal,
      },
      correctionBefore,
      end.snapshot,
      {
        verdict: "FLAGGED",
        reason: reason + (end.problem === undefined ? "" : `. The state after it ${stateNote(end)}`),
      }
    );
    return { entry: failed.entry, halted: pause, corrected: false };
  };

  if (start.problem !== undefined) {
    const why = `the connected state ${start.problem.why}`;
    return correctionFailed(
      `Not executed: ${why}`,
      correctionInput,
      {},
      `Correction "${correctionName}" was not executed: ${why}. The snapshots here repeat the last state MAP captured`
    );
  }

  if (!correctionTool) {
    return correctionFailed(`Tool "${correctionName}" not registered with MAP`, correctionInput);
  }

  // The critic chose this tool call, not the agent. It passes the same
  // gate: an ESCALATE tool still waits for a human, a RESTORE tool still
  // captures first.
  const correctionGate = await beforeExecute(
    options,
    correctionTool,
    correctionName,
    correctionInput,
    correctionBefore,
    entry.id
  );
  if (!correctionGate.run) {
    return { entry: correctionGate.entry, halted: correctionGate.halted, corrected: false };
  }

  let correctionOutput: unknown;
  try {
    correctionOutput = own(await correctionTool.execute(correctionGate.input));
  } catch (error) {
    // The correction was attempted and failed. Log the attempt, as for any
    // failed tool call; the original (bad) entry is already logged.
    return correctionFailed(
      messageOf(error),
      correctionGate.recorded,
      reversalOfFailedCall(correctionTool, correctionGate.capturedState)
    );
  }

  // Log the correction, with what rollback needs to reverse it
  const correctionAfter = captureAfter(getState);
  const correction = await record(
    ledger,
    {
      tool: correctionName,
      input: correctionGate.recorded,
      output: correctionOutput,
      reversalStrategy: correctionTool.reversal?.strategy,
      capturedState: correctionGate.capturedState,
    },
    correctionBefore,
    correctionAfter.snapshot,
    correctionAfter.problem === undefined
      ? { verdict: "PASS", reason: "Auto-correction applied" }
      : {
          verdict: "FLAGGED",
          reason: `Correction "${correctionName}" ran, and the state after it ${stateNote(correctionAfter)}`,
        }
  );
  if (correction.reduced || correctionAfter.problem !== undefined) {
    // The correction ran, and its record is not exact: stop for a person.
    return { entry: correction.entry, halted: pause, corrected: true };
  }

  // Emit correction:applied event
  ledger.emit({
    type: "correction:applied",
    original: entry,
    corrected: correction.entry,
  });

  return { entry: correction.entry, halted: false, corrected: true };
}

/**
 * Run a sequence of tool calls through the MAP harness, one after another.
 * This is the "agent loop" — but MAP doesn't run the agent itself.
 * Instead, it wraps whatever tool calls the agent makes.
 *
 * Can be called with a pre-planned sequence for testing,
 * or invoked by the agent's tool dispatch in production.
 */
export async function executeSequence(
  options: ExecutorOptions,
  actions: Array<{ tool: string; input: Record<string, unknown> }>
): Promise<ExecutionResult> {
  let actionsExecuted = 0;
  let correctionsApplied = 0;
  let flagsRaised = 0;
  let haltedByFlag = false;
  let haltEntry: string | undefined;

  const maxActions = options.config.maxActions ?? 50;

  for (const action of actions) {
    if (actionsExecuted >= maxActions) break;

    const result = await executeAction(options, action.tool, action.input);
    actionsExecuted++;

    if (result.corrected) correctionsApplied++;
    // An action needs a person when it is FLAGGED, or when the critic
    // rejected it and its correction was not applied.
    const verdict = result.entry.critic.verdict;
    if (verdict === "FLAGGED" || (verdict === "CORRECTED" && !result.corrected)) {
      flagsRaised++;
    }
    if (result.halted) {
      haltedByFlag = true;
      haltEntry = result.entry.id;
      break;
    }
  }

  // Emit session complete
  options.ledger.emit({
    type: "session:complete",
    totalActions: actionsExecuted,
    totalCorrections: correctionsApplied,
    totalFlags: flagsRaised,
  });

  // The run is over and its entries are written. A state that cannot be
  // read now must not turn the result into an exception: the entry that
  // halted the run says what happened.
  let finalState: unknown;
  try {
    finalState = options.getState();
  } catch {
    finalState = undefined;
  }

  return {
    // A run that `maxActions` cut short did not do what it was asked to.
    success: !haltedByFlag && actionsExecuted === actions.length,
    finalState,
    actionsExecuted,
    correctionsApplied,
    flagsRaised,
    haltedByFlag,
    haltEntry,
  };
}
