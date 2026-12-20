// =============================================================================
// MAP Ledger — Append-only cryptographic action log
//
// The ledger is the core data structure of the MAP protocol. It follows
// a "messages as state" pattern: the ledger IS the execution state.
// The full history of what happened, why, and what the state was at
// every point is reconstructible from the ledger alone.
//
// Each entry chains to the previous via SHA-256 hash, making the ledger
// tamper-evident. Modify one entry and every subsequent hash breaks.
// =============================================================================

import { randomUUID } from "crypto";
import type {
  LedgerEntry,
  ActionRecord,
  CriticResult,
  MAPEventHandler,
  MAPEvent,
} from "./protocol.js";
import { MAP_VERSION, MAP_PROTOCOL } from "./protocol.js";
import { captureSnapshot, computeEntryHash, jsonCopy, recordCopy, snapshotOfRecorded } from "./snapshot.js";
import type { StateSnapshot } from "./snapshot.js";
import { LedgerStore } from "./store.js";

/**
 * An action and a critic's result as an entry holds them: JSON copies,
 * taken now. Throws for what the ledger does not record: a value JSON cannot
 * hold exactly (a number that is not finite, a BigInt, a cycle), and an
 * input, an output, a captured state or a correction's input nested deeper
 * than `MAX_NESTING`.
 */
export function recordForm(
  action: ActionRecord,
  critic: CriticResult
): { action: ActionRecord; critic: CriticResult } {
  return { action: recordCopy(action, 1), critic: recordCopy(critic, 2) };
}

export class Ledger {
  private entries: LedgerEntry[] = [];
  private listeners: MAPEventHandler[] = [];
  private store?: LedgerStore;
  /** The last write in line. It never rejects. */
  private tail: Promise<unknown> = Promise.resolve();
  /** Writes in line or under way */
  private waiting = 0;

  constructor(options?: { store?: LedgerStore }) {
    this.store = options?.store;
  }

  /**
   * Static factory to create and initialize a ledger from a persistent store.
   * This is the recommended way to instantiate a ledger when using a store.
   */
  static async load(options?: { store?: LedgerStore }): Promise<Ledger> {
    const ledger = new Ledger(options);
    await ledger.init();
    return ledger;
  }

  /**
   * Initialize the ledger by loading entries from the persistent store.
   * Should be called after instantiation if not using Ledger.load().
   *
   * Called again later, it reloads. A reload takes its turn among the
   * writes: one that read the store while an entry was being written would
   * put memory back to what the store held a moment earlier.
   */
  async init(): Promise<void> {
    const store = this.store;
    if (!store) return;
    return this.inTurn(async () => {
      // An entry with no status is ACTIVE (the protocol's default).
      this.entries = (await store.getEntries()).map((entry) =>
        entry.status === undefined ? { ...entry, status: "ACTIVE" } : entry
      );
    });
  }

  /**
   * Subscribe to ledger events for real-time UI updates.
   * Returns an unsubscribe function.
   */
  on(handler: MAPEventHandler): () => void {
    this.listeners.push(handler);
    return () => {
      this.listeners = this.listeners.filter((h) => h !== handler);
    };
  }

  /**
   * Emit an event to all listeners.
   * Exposed for use by the executor harness. Listener errors are caught
   * to prevent a broken handler from corrupting ledger state.
   *
   * @internal
   */
  emit(event: MAPEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must never corrupt the ledger.
      }
    }
  }

  /**
   * Run `write` after every write asked for before it. The ledger is one
   * chain, and each entry is built on the one before: two writes under way
   * at once would chain to an entry the store has not confirmed, and a
   * refusal would then leave memory and the store apart.
   *
   * A write that never settles keeps its turn, and nothing after it on this
   * ledger completes: give the store's client a timeout.
   */
  private inTurn<T>(write: () => Promise<T>): Promise<T> {
    this.waiting++;
    const done = this.tail.then(write).finally(() => {
      this.waiting--;
    });
    this.tail = done.catch(() => undefined);
    return done;
  }

  /** Whether a write (or a reload) is in line or under way: an entry in memory may not be in the store yet. */
  get writing(): boolean {
    return this.waiting > 0;
  }

  /** Resolves once no write is in line or under way. */
  async settled(): Promise<void> {
    while (this.waiting > 0) await this.tail;
  }

  /**
   * Append a new entry to the ledger.
   *
   * Takes the action performed, the state before and after, and the
   * critic's verdict. Computes the cryptographic hash chaining this
   * entry to the previous one.
   *
   * The entry holds JSON copies of what it was given, and the hash is the
   * hash of those copies: what is in memory is what a store holds, and
   * changing the original afterwards changes nothing here. Throws, and
   * writes nothing, for an action or a critic's result holding a value JSON
   * cannot hold exactly (a number that is not finite, a BigInt, a cycle),
   * for a state holding a BigInt or a cycle, and for a value nested deeper
   * than 64 levels (see `recordForm` and `captureSnapshot`). In a state a
   * number that is not finite is recorded as null, as JSON writes it.
   *
   * What it is given is recorded as it is: the check of a critic's result
   * against the protocol's shape is the executor's (see `review`), and a
   * caller that appends directly answers for the shape itself.
   *
   * Appends run one at a time, in the order they were asked for. The copies
   * and the two snapshots are taken when `append` is called, not when its
   * turn comes.
   */
  async append(
    action: ActionRecord,
    stateBefore: unknown,
    stateAfter: unknown,
    critic: CriticResult
  ): Promise<LedgerEntry> {
    return this.appendCaptured(action, captureSnapshot(stateBefore), captureSnapshot(stateAfter), critic);
  }

  /**
   * `append`, for a caller that captured the two states when it read them
   * (with `captureSnapshot`) and not when the entry is written. The executor
   * does: by the time it writes an entry the state may have moved on.
   */
  async appendCaptured(
    action: ActionRecord,
    before: StateSnapshot,
    after: StateSnapshot,
    critic: CriticResult
  ): Promise<LedgerEntry> {
    const recorded = recordForm(action, critic);
    return this.inTurn(() => this.appendNow(recorded.action, before, after, recorded.critic));
  }

  /** Write an entry. `action` and `critic` are the ledger's own copies. */
  private async appendNow(
    action: ActionRecord,
    before: StateSnapshot,
    after: StateSnapshot,
    critic: CriticResult
  ): Promise<LedgerEntry> {
    // From the last entry, not from the count: a ledger loaded with a gap in
    // it still gets a sequence number no entry has.
    const last = this.entries[this.entries.length - 1];
    const sequence = last === undefined ? 0 : last.sequence + 1;
    const parentHash = last === undefined ? "0".repeat(64) : last.hash;

    const hash = computeEntryHash(sequence, action, before.hash, after.hash, parentHash, critic);

    const entry: LedgerEntry = {
      id: randomUUID(),
      sequence,
      timestamp: new Date().toISOString(),
      action,
      stateBefore: before.hash,
      stateAfter: after.hash,
      snapshots: {
        before: before.serialized,
        after: after.serialized,
      },
      parentHash,
      hash,
      critic,
      status: "ACTIVE",
    };

    this.entries.push(entry);

    if (this.store) {
      try {
        await this.store.append(entry);
      } catch (error) {
        // Refused, or written and the reply lost? Ask the store: an entry it
        // holds is in the ledger, whatever the error said. A store answers a
        // miss with undefined, and some with null.
        let stored = false;
        try {
          stored = (await this.store.getEntry(entry.id)) != null;
        } catch {
          // the store cannot say
        }
        if (!stored) {
          // Not stored, so not in the ledger: memory and the store stay one
          // chain, and the next entry does not chain to one the store never
          // got. This entry and no other is taken out.
          const at = this.entries.lastIndexOf(entry);
          if (at !== -1) this.entries.splice(at, 1);
          throw error;
        }
      }
    }

    this.emit({ type: "action:complete", entry });
    this.emit({ type: "critic:verdict", entry });

    if (critic.verdict === "FLAGGED") {
      this.emit({ type: "flagged", entry });
    }

    return entry;
  }

  /**
   * Record a rollback to `targetId`: append a rollback entry to the ledger
   * (the rollback itself is provenance), and mark the target and the entries
   * after it as ROLLED_BACK. Returns the state snapshot from before the
   * target entry.
   *
   * This writes the ledger and nothing else: no reverser runs. To reverse
   * the actions too, use `MAP.rollbackTo` or `executeRollback`.
   *
   * `options.only` limits the entries marked to those ids. Without it every
   * entry from the target onwards is marked.
   *
   * It takes its turn among the appends: every entry asked for before it is
   * written first, and none is written between its rollback entry and the
   * last status. The state it returns is a copy.
   */
  async rollbackTo(
    targetId: string,
    options: {
      only?: readonly string[];
      /** @internal `rollback:start` was already emitted by the caller */
      announced?: boolean;
    } = {}
  ): Promise<{ state: unknown; entriesReverted: number; rollbackEntry: LedgerEntry }> {
    return this.inTurn(() => this.rollbackNow(targetId, options));
  }

  private async rollbackNow(
    targetId: string,
    options: { only?: readonly string[]; announced?: boolean }
  ): Promise<{ state: unknown; entriesReverted: number; rollbackEntry: LedgerEntry }> {
    const targetIdx = this.entries.findIndex((e) => e.id === targetId);
    if (targetIdx === -1) {
      throw new Error(`Ledger entry ${targetId} not found`);
    }

    const target = this.entries[targetIdx];
    if (target.status === "ROLLED_BACK") {
      throw new Error(`Ledger entry ${targetId} is already rolled back`);
    }
    if (!options.announced) this.emit({ type: "rollback:start", targetId });

    const only = options.only === undefined ? undefined : new Set(options.only);
    const marked = this.entries
      .slice(targetIdx)
      .filter((e) => e.status !== "ROLLED_BACK" && (only === undefined || only.has(e.id)));
    const markedIds = new Set(marked.map((e) => e.id));
    const reverted = marked.length;

    // Append a rollback entry — the rollback itself is part of the chain
    const rollbackAction: ActionRecord = {
      tool: "ROLLBACK",
      input: { targetId, targetSequence: target.sequence },
      output: { entriesReverted: reverted, restoredToHash: target.stateBefore },
    };

    // State before the rollback entry = the after-state of the last entry
    // this rollback leaves committed
    const lastCommitted = [...this.entries]
      .reverse()
      .find((e) => e.status === "ACTIVE" && e.action.tool !== "ROLLBACK" && !markedIds.has(e.id));
    const currentState = lastCommitted?.snapshots.after ?? target.snapshots.before;

    // The rollback entry is written first: it is hashed and chained, and the
    // statuses are not. If the store refuses it, nothing has been marked.
    const rollbackEntry = await this.appendNow(
      rollbackAction,
      snapshotOfRecorded(currentState),
      snapshotOfRecorded(target.snapshots.before),
      { verdict: "PASS", reason: `Rollback to entry ${target.sequence}` }
    );

    // Then the statuses: newest first, and the store before memory. If the
    // store fails part-way, memory and the store still agree, and the target
    // is still ACTIVE, so the same rollback can be run again to finish.
    for (const entry of [...marked].reverse()) {
      if (this.store) {
        await this.store.updateStatus(entry.id, "ROLLED_BACK");
      }
      const index = this.entries.findIndex((e) => e.id === entry.id);
      if (index !== -1) {
        this.entries[index] = { ...this.entries[index], status: "ROLLED_BACK" };
      }
    }

    this.emit({ type: "rollback:complete", targetId, entriesReverted: reverted });

    // The state to restore to: a copy, so that whoever adopts it as the live
    // state and changes it later does not change this ledger's snapshot.
    return { state: jsonCopy(target.snapshots.before), entriesReverted: reverted, rollbackEntry };
  }

  /**
   * Get all ledger entries.
   */
  getEntries(): readonly LedgerEntry[] {
    return this.entries;
  }

  /**
   * Get only committed (non-rolled-back) entries.
   */
  getCommittedEntries(): LedgerEntry[] {
    return this.entries.filter((e) => e.status === "ACTIVE");
  }

  /**
   * Get a single entry by ID.
   */
  getEntry(id: string): LedgerEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  /**
   * Export the full ledger as a JSON-serializable object.
   * Suitable for audit compliance, regulatory export, or debugging.
   */
  export(): {
    protocol: string;
    version: string;
    entries: LedgerEntry[];
    stats: {
      total: number;
      committed: number;
      rolledBack: number;
      corrections: number;
      flags: number;
    };
  } {
    return {
      protocol: MAP_PROTOCOL,
      version: MAP_VERSION,
      entries: [...this.entries],
      stats: this.getStats(),
    };
  }

  /**
   * Get summary statistics for the session.
   */
  getStats() {
    const committed = this.entries.filter(
      (e) => e.status === "ACTIVE" && e.action.tool !== "ROLLBACK"
    ).length;
    const rolledBack = this.entries.filter(
      (e) => e.status === "ROLLED_BACK"
    ).length;
    const corrections = this.entries.filter(
      (e) => e.critic.verdict === "CORRECTED"
    ).length;
    const flags = this.entries.filter(
      (e) => e.critic.verdict === "FLAGGED"
    ).length;

    return {
      total: this.entries.length,
      committed,
      rolledBack,
      corrections,
      flags,
    };
  }

  /**
   * Clear the ledger. Intended for testing and session reset only.
   * WARNING: This destroys the audit trail irreversibly.
   * @internal
   */
  async clear(): Promise<void> {
    return this.inTurn(async () => {
      // The store first: if it refuses, memory still matches it.
      if (this.store) {
        await this.store.clear();
      }
      this.entries = [];
    });
  }
}
