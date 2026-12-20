// =============================================================================
// MAP Rollback — reverse the actions, set the state back, record the revert
//
// The ledger holds the full serialized state before every action, and what
// each tool needs to reverse its call. Rolling back to entry N runs the
// reversers of N and every later entry, sets the connected state back to the
// snapshot from before N, and writes the rollback to the ledger.
//
// The rollback itself is logged to the ledger — you can audit the undo.
// This makes the rollback operation part of the provenance chain, not
// something that happens outside of it.
//
// Key insight: rollback is not "undo." Undo implies removing history.
// Rollback preserves the full history (including the mistake) and adds
// a new entry showing the revert. The audit trail is always complete.
//
// Semantics (the order and the stop-on-failure rule are the Python
// implementation's `Map.rollback_to`):
//
//   - One rollback of a ledger runs at a time. A second one started while
//     the first is still running throws.
//   - The entries of a rollback are fixed when it starts: the target and
//     every later entry still ACTIVE. Only those are reversed, and only
//     those are marked ROLLED_BACK. An entry appended while the rollback
//     runs (a compensator that records its own refund, say) is not part of
//     it.
//   - Reversers run newest entry first, oldest last (saga order).
//   - RESTORE entries call the tool's `restore(capturedState)`; COMPENSATE
//     entries call its `compensate(input, output)` with the input and output
//     the ledger recorded. Each reverser is handed copies. Nothing is read
//     through the schema again: the recorded input is the schema's reading
//     of what was sent when that reading is plain JSON, and otherwise the
//     input as it was sent (see `executor.ts`).
//   - If an entry marked RESTORE or COMPENSATE has nothing to reverse it
//     with, rollback throws `RollbackError` before any reverser runs.
//   - Once every reverser has run, the connected state is set back to the
//     snapshot from before the target (`applyState`), and then the ledger is
//     written: the ROLLBACK entry first, then every entry of the rollback
//     marked ROLLED_BACK, whether it had a reverser or not.
//     `rollback:complete` is emitted last.
//   - If a reverser throws, rollback stops and throws `RollbackError`. The
//     ledger is left as it was: no entry is marked ROLLED_BACK and no
//     ROLLBACK entry is appended. A rollback that failed this way leaves no
//     trace in the ledger.
//   - Reversers that ran have changed the outside world and MAP cannot take
//     that back. `RollbackError.reversed` lists every entry of the rollback
//     whose reversal is done: those reversed in this attempt and those the
//     attempt was told to skip. Because the ledger still shows them ACTIVE,
//     the next attempt has to be told:
//
//       await map.rollbackTo(id, { skip: error.reversed });
//
//     The list carries over from attempt to attempt, so the same line is
//     right however many attempts it takes.
//   - MAP cannot tell whether a reverser that threw took effect first (a
//     refund issued, then a timeout reading the reply). That entry is not in
//     `reversed`. Whoever retries has to check, and add its id to `skip` if
//     it did. A reverser that is safe to run twice removes the question.
//   - `skip` is also the way past an entry that can never be reversed by its
//     tool (for example one recorded with no captured state), once it has
//     been put right by hand.
//   - If every reverser ran and the connected state then could not be set
//     back (`applyState` threw), rollback throws `RollbackError` with
//     `phase: "state"`; if the ledger then could not be written (the store
//     failed), with `phase: "record"`. Rolling back again with
//     `skip: error.reversed` finishes without running any reverser a second
//     time. The state is set back again on the retry, to the same snapshot.
//     In phase "state" the ledger is unchanged. In phase "record" it is
//     unchanged if the store refused the ROLLBACK entry; if the store failed
//     at a status after that, the entry is written and some entries are
//     marked, in memory and in the store alike. The target is still ACTIVE,
//     and the retry writes a ROLLBACK entry of its own and marks the rest,
//     the first attempt's entry among them.
//   - A rollback waits for every ledger write asked for before it, so that
//     what it marks is in the store. It does not wait for a tool call that
//     is still running: calls on one MAP must not overlap with a rollback.
// =============================================================================

import type { Ledger } from "./ledger.js";
import type { LedgerEntry, MAPTool } from "./protocol.js";
import { jsonCopy } from "./snapshot.js";

export interface RollbackResult {
  /** The restored state */
  state: unknown;
  /** Number of entries marked as ROLLED_BACK */
  entriesReverted: number;
  /** The ledger entry for the rollback action itself */
  rollbackEntry: LedgerEntry;
}

export interface RollbackOptions {
  /**
   * Ids of entries whose reverser must not run: it already ran in an earlier
   * attempt (`RollbackError.reversed`), or the action was reversed by hand.
   * The entries are still marked ROLLED_BACK. Each id has to name an entry
   * of this rollback: the target or a later one. One id may be given on its
   * own.
   */
  skip?: string | readonly string[];
}

/**
 * Thrown when a rollback could not be completed.
 */
export class RollbackError extends Error {
  /**
   * Where the rollback stopped:
   *
   * - `"plan"`: a check before any reverser ran in this attempt. The ledger
   *   is unchanged.
   * - `"reverse"`: a reverser threw. The ledger is unchanged. MAP cannot
   *   tell whether that reverser took effect before it threw.
   * - `"state"`: every reverser ran, and the connected state could not be
   *   set back (`setState` threw). The ledger is unchanged.
   * - `"record"`: every reverser ran (and the connected state, if there is
   *   one, was set back), and the ledger could not be written.
   */
  readonly phase: "plan" | "reverse" | "state" | "record";
  /** Id of the entry the failure is about. In phases `"state"` and `"record"`, the target. */
  readonly entryId: string;
  /** Sequence number of that entry */
  readonly sequence: number;
  /** The tool that made the entry */
  readonly tool: string;
  /** The reversal strategy the entry was recorded with, if it has one */
  readonly strategy?: "RESTORE" | "COMPENSATE";
  /**
   * Ids of every entry of this rollback whose reversal is done, newest
   * first: those reversed in this attempt and those named in `skip`. Their
   * effects on external systems stand. To finish the rollback, fix the
   * failure and roll back again with this list as `skip`; without it their
   * reversers run a second time.
   *
   * In phase `"reverse"` the entry that failed (`entryId`) is not in the
   * list. If its reverser did take effect before it threw, add its id.
   */
  readonly reversed: readonly string[];

  constructor(
    phase: "plan" | "reverse" | "state" | "record",
    entry: LedgerEntry,
    reason: string,
    reversed: readonly string[],
    cause?: unknown
  ) {
    const strategy = entry.action.reversalStrategy;
    const reversible = strategy === "RESTORE" || strategy === "COMPENSATE" ? strategy : undefined;
    const subject = `entry ${entry.id} (sequence ${entry.sequence}, tool "${entry.action.tool}"${
      reversible === undefined ? "" : `, ${reversible}`
    })`;
    const count = reversed.length;
    const carried =
      count === 0
        ? ""
        : ` ${count} ${count === 1 ? "entry is" : "entries are"} already reversed: pass error.reversed as "skip" when you retry, or ${
            count === 1 ? "its reverser runs" : "their reversers run"
          } again.`;
    const message =
      phase === "plan"
        ? `Cannot rollback: ${subject} ${reason}. No reverser ran in this attempt and the ledger is unchanged.${carried}`
        : phase === "reverse"
          ? `Cannot rollback: the reverser of ${subject} threw: ${reason}. MAP cannot tell whether it took effect first: check, and add this entry's id to "skip" if it did. The ledger is unchanged.${carried}`
          : `${
              phase === "state"
                ? `Rollback not finished: the connected state could not be set back (${reason}). The ledger is unchanged.`
                : `Rollback not recorded: the ledger could not be written (${reason}).`
            }${
              count === 0
                ? ` Roll back to entry ${entry.id} again to finish it.`
                : ` Every reverser has run. Roll back to entry ${entry.id} again with error.reversed as "skip": no reverser runs twice, and ${
                    phase === "state" ? "the state is set back and the rollback recorded" : "the ledger is brought up to date"
                  }.`
            }`;
    super(message, cause === undefined ? undefined : { cause });
    this.name = "RollbackError";
    this.phase = phase;
    this.entryId = entry.id;
    this.sequence = entry.sequence;
    this.tool = entry.action.tool;
    this.strategy = reversible;
    this.reversed = [...reversed];
  }
}

type ReversibleTool = MAPTool & {
  restore?: (captured: unknown) => unknown;
  compensate?: (input: unknown, output: unknown) => unknown;
};

interface Step {
  entry: LedgerEntry;
  reverse: () => unknown;
}

interface Plan {
  /** The entries of this rollback, newest first: the target and every later entry still ACTIVE. */
  affected: LedgerEntry[];
  /** The reversers to run, newest first. */
  steps: Step[];
  /** Ids of affected entries that need reversing and that `skip` says are already reversed. */
  done: Set<string>;
}

/**
 * Whether `entry` is a critic's correction that 0.2.0 recorded and that needs
 * reversing. 0.2.0 wrote a correction with no reversal strategy, whatever its
 * tool declared. If that tool reverses its calls today, this call needed
 * reversing too, and the entry does not say how.
 */
function isUnmarkedCorrection(entry: LedgerEntry, tool: MAPTool | undefined): boolean {
  const declared = tool?.reversal?.strategy;
  return (
    entry.action.reversalStrategy === undefined &&
    entry.critic.verdict === "PASS" &&
    entry.critic.reason === "Auto-correction applied" &&
    (declared === "RESTORE" || declared === "COMPENSATE")
  );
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

/** `ids` in the order of `affected` (newest first). */
const inOrder = (affected: readonly LedgerEntry[], ids: ReadonlySet<string>): string[] =>
  affected.filter((entry) => ids.has(entry.id)).map((entry) => entry.id);

/**
 * Plan the reversal of every ACTIVE entry from `target` onwards, newest
 * first. Runs nothing. Throws `RollbackError` if an entry that needs a
 * reverser has nothing to reverse it with, so that a rollback which cannot
 * finish does not start.
 */
function planReversal(
  ledger: Ledger,
  target: LedgerEntry,
  tools: ReadonlyMap<string, MAPTool>,
  skip: ReadonlySet<string>
): Plan {
  const affected = ledger
    .getEntries()
    .filter((e) => e.sequence >= target.sequence && e.status === "ACTIVE")
    .sort((a, b) => b.sequence - a.sequence);

  // ESCALATE entries never ran, and entries without a strategy (plain tools,
  // COMPENSATE calls that threw, earlier ROLLBACK entries) declared nothing
  // to reverse. The one exception is a correction recorded by 0.2.0.
  const toolOf = (e: LedgerEntry) => tools.get(e.action.tool) as ReversibleTool | undefined;
  const reversible = (e: LedgerEntry) =>
    e.action.reversalStrategy === "RESTORE" || e.action.reversalStrategy === "COMPENSATE";
  const needsReversing = (e: LedgerEntry) => reversible(e) || isUnmarkedCorrection(e, toolOf(e));

  const done = new Set(affected.filter((e) => needsReversing(e) && skip.has(e.id)).map((e) => e.id));
  const steps: Step[] = [];

  for (const entry of affected) {
    if (!needsReversing(entry) || done.has(entry.id)) continue;

    const tool = toolOf(entry);
    const fail = (reason: string) => new RollbackError("plan", entry, reason, inOrder(affected, done));

    if (!reversible(entry)) {
      throw fail(
        `is a correction that 0.2.0 recorded with no reversal strategy, and its tool reverses its calls today: MAP cannot tell what reverses this one. Reverse it by hand, then pass its id in "skip"`
      );
    }

    // A reverser is handed copies: one that changes what it is given (fills
    // in a field before sending it back, say) does not change the ledger.
    if (entry.action.reversalStrategy === "RESTORE") {
      const captured = entry.action.capturedState;
      if (captured === undefined) {
        throw fail("holds no captured state to restore");
      }
      const restore = tool?.restore;
      if (typeof restore !== "function") {
        throw fail("has no restore function registered for its tool");
      }
      steps.push({ entry, reverse: () => restore.call(tool, jsonCopy(captured)) });
    } else {
      const compensate = tool?.compensate;
      if (typeof compensate !== "function") {
        throw fail("has no compensate function registered for its tool");
      }
      // The recorded input is the input `execute` ran with. It is not read
      // through the schema a second time: a default that draws a new id, or
      // a rule about the clock, would give the compensator something
      // `execute` never saw, or refuse an input that already ran.
      const { input, output } = entry.action;
      steps.push({ entry, reverse: () => compensate.call(tool, jsonCopy(input), jsonCopy(output)) });
    }
  }

  return { affected, steps, done };
}

/**
 * Run the planned reversers in order. Throws `RollbackError` on the first
 * one that fails, listing every entry whose reversal is done.
 */
async function runReversers(plan: Plan): Promise<void> {
  const done = new Set(plan.done);
  for (const { entry, reverse } of plan.steps) {
    try {
      await reverse();
    } catch (error) {
      throw new RollbackError("reverse", entry, messageOf(error), inOrder(plan.affected, done), error);
    }
    done.add(entry.id);
  }
}

/** Ledgers with a rollback in flight. */
const rollingBack = new WeakSet<Ledger>();

/**
 * Execute a rollback to a specific ledger entry.
 *
 * 1. If `tools` is given, runs the reversers of the affected entries,
 *    newest first (see the semantics at the top of this file), leaving out
 *    the entries named in `options.skip`. A failure throws `RollbackError`
 *    and leaves the ledger untouched.
 * 2. If `applyState` is given, hands it a copy of the state from before the
 *    target entry. `MAP.rollbackTo` passes the `setState` it was connected
 *    with. If it throws, the rollback stops with phase `"state"` and the
 *    ledger is untouched.
 * 3. Appends a ROLLBACK entry to the ledger (provenance of the undo)
 * 4. Marks the affected entries as ROLLED_BACK
 * 5. Returns a copy of the restored state
 *
 * Without `tools` no reverser runs and external systems are not touched
 * (`applyState`, if given, is still called). `MAP.rollbackTo` always passes
 * its tools.
 *
 * Without `applyState` the caller is responsible for applying the returned
 * state to their environment.
 */
export async function executeRollback(
  ledger: Ledger,
  targetId: string,
  tools?: ReadonlyMap<string, MAPTool>,
  options?: RollbackOptions | null,
  applyState?: (state: unknown) => unknown
): Promise<RollbackResult> {
  // Two rollbacks at once would each find the same entries ACTIVE and each
  // run their reversers. Checked first, before anything awaits.
  if (rollingBack.has(ledger)) {
    throw new Error("Cannot rollback: another rollback of this ledger is still running");
  }
  rollingBack.add(ledger);

  let failure: RollbackError | undefined;
  try {
    // An entry is in memory before its store has confirmed it. Wait for
    // every write under way, so that each entry planned below is one the
    // store holds, and its status can be written when the time comes.
    // Nothing between the end of this loop and the plan awaits.
    while (ledger.writing) await ledger.settled();

    const entry = ledger.getEntry(targetId);
    if (!entry) {
      throw new Error(`Cannot rollback: entry ${targetId} not found`);
    }

    if (entry.status === "ROLLED_BACK") {
      throw new Error(
        `Cannot rollback: entry ${targetId} is already rolled back`
      );
    }

    // One id given on its own is a list of one.
    const named = options?.skip ?? [];
    const skip = new Set<string>(typeof named === "string" ? [named] : named);
    for (const id of skip) {
      // A wrong id would let the reverser it was meant for run again.
      const skipped = ledger.getEntry(id);
      if (!skipped) {
        throw new Error(`Cannot rollback: "skip" names entry ${id}, which is not in the ledger`);
      }
      if (skipped.sequence < entry.sequence) {
        throw new Error(
          `Cannot rollback: "skip" names entry ${id} (sequence ${skipped.sequence}), which comes before the target (sequence ${entry.sequence}) and is not part of this rollback`
        );
      }
    }

    const plan: Plan = tools
      ? planReversal(ledger, entry, tools, skip)
      : { affected: [], steps: [], done: new Set() };

    ledger.emit({ type: "rollback:start", targetId });
    await runReversers(plan);

    const reversed = new Set([...plan.done, ...plan.steps.map((step) => step.entry.id)]);

    // The connected state goes back before the ledger says the rollback
    // happened, and before `rollback:complete`: whoever resumes on that
    // event finds the state the rollback returns.
    if (applyState) {
      try {
        await applyState(jsonCopy(entry.snapshots.before));
      } catch (error) {
        throw new RollbackError("state", entry, messageOf(error), inOrder(plan.affected, reversed), error);
      }
    }

    // Mark exactly the entries that were planned. Without tools there is no
    // plan, and the ledger marks every entry from the target onwards.
    try {
      return await ledger.rollbackTo(targetId, {
        only: tools ? plan.affected.map((e) => e.id) : undefined,
        announced: true,
      });
    } catch (error) {
      throw new RollbackError("record", entry, messageOf(error), inOrder(plan.affected, reversed), error);
    }
  } catch (error) {
    if (error instanceof RollbackError) failure = error;
    throw error;
  } finally {
    rollingBack.delete(ledger);
    // After the lock is released, so that a handler may retry at once.
    if (failure !== undefined) ledger.emit({ type: "error", error: failure });
  }
}

/**
 * Find the most recent entry that was FLAGGED or CORRECTED.
 * Useful for "rollback to last known good state" UX.
 */
export function findLastProblem(
  ledger: Ledger
): LedgerEntry | undefined {
  const entries = ledger.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      entry.status === "ACTIVE" &&
      (entry.critic.verdict === "FLAGGED" || entry.critic.verdict === "CORRECTED")
    ) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Find the entry to roll back to in order to undo the most recent problem.
 * Rolling back TO this entry reverts it and everything after it,
 * restoring the state from before this entry's action.
 *
 * That is the most recent FLAGGED or CORRECTED entry, with one exception.
 * When that entry is a correction which could not be applied (it failed, or
 * was held at the gate), the action the critic rejected is still in effect,
 * and the safe point is that action.
 *
 * The executor writes such an entry directly after the action it was for,
 * and names that action in `output.correctionFor`. A tool writes its own
 * output, so the name alone is not believed: it has to be the entry
 * directly before, and that entry has to be one the critic corrected.
 *
 * If another call was recorded between the two (two `execute` calls running
 * at once), the link is not followed and the safe point is the attempt
 * itself. Rolling back to it leaves the rejected action as the most recent
 * problem, so a second call to this function finds it.
 */
export function findSafePoint(
  ledger: Ledger
): LedgerEntry | undefined {
  const problem = findLastProblem(ledger);
  if (!problem) return undefined;

  const output: unknown = problem.action.output;
  const correctionFor =
    typeof output === "object" && output !== null
      ? (output as { correctionFor?: unknown }).correctionFor
      : undefined;
  if (typeof correctionFor === "string") {
    const rejected = ledger.getEntry(correctionFor);
    if (
      rejected &&
      rejected.status === "ACTIVE" &&
      rejected.critic.verdict === "CORRECTED" &&
      rejected.sequence === problem.sequence - 1
    ) {
      return rejected;
    }
  }
  return problem;
}
