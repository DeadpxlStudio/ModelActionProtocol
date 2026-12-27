// =============================================================================
// MAP — Main class
//
// The public API for @model-action-protocol/core. Three concepts: register tools, run, rollback.
//
//   const map = await MAP.load({ executor: 'sonnet', critic: 'haiku' });
//   map.registerTool('updateRecord', schema, fn);
//   const session = await map.run({ goal: '...', actions: [...] });
//   await map.rollbackTo(entryId);
//   map.exportLedger();
//
// The protocol is MAP. The rollback is the moat.
// =============================================================================

import type {
  MAPTool,
  MAPConfig,
  MAPEventHandler,
  LedgerEntry,
} from "./protocol.js";
import { Ledger } from "./ledger.js";
import type { CriticFunction } from "./critic.js";
import { executeAction, executeSequence } from "./executor.js";
import { executeRollback, findLastProblem, findSafePoint } from "./rollback.js";
import type { RollbackOptions } from "./rollback.js";
import { reversalGap } from "./tool-builder.js";
import { verifyChain } from "./snapshot.js";
import type { z } from "zod";

export class MAP {
  private tools: Map<string, MAPTool> = new Map();
  private config: MAPConfig;
  private critic: CriticFunction;
  private ledger: Ledger;
  private stateGetter: (() => unknown) | null = null;
  private stateSetter: ((state: unknown) => void) | null = null;

  constructor(config: MAPConfig, critic: CriticFunction) {
    this.config = config;
    this.critic = critic;
    this.ledger = new Ledger({ store: config.store });
  }

  /**
   * Static factory to create and initialize a MAP instance.
   * Recommended way to instantiate if using a persistent store.
   */
  static async load(config: MAPConfig, critic: CriticFunction): Promise<MAP> {
    const map = new MAP(config, critic);
    await map.init();
    return map;
  }

  /**
   * Initialize the MAP instance (loads ledger from store).
   */
  async init(): Promise<void> {
    await this.ledger.init();
  }

  // ─── Tool Registration ──────────────────────────────────────────────────

  /**
   * Register a tool that agents can call.
   * MAP wraps every call with state snapshots, critic review, and ledger logging.
   */
  registerTool<TInput, TOutput>(
    name: string,
    description: string,
    inputSchema: z.ZodType<TInput>,
    execute: (input: TInput) => Promise<TOutput>
  ): void {
    this.assertNameFree(name);
    this.tools.set(name, { name, description, inputSchema, execute });
  }

  /**
   * Register a pre-built MAPTool object.
   *
   * Throws if the tool declares a reversal strategy MAP could not carry
   * out: RESTORE without `capture()` and `restore()`, COMPENSATE without
   * `compensate()`, or a strategy that is none of the three. Such a tool
   * would run and then could not be rolled back. Throws too for a tool that
   * has `compensate()` or `restore()` and declares nothing: MAP would never
   * call it.
   */
  addTool(tool: MAPTool): void {
    this.assertNameFree(tool.name);
    const gap = reversalGap(tool);
    if (gap !== undefined) {
      const declared: unknown = tool.reversal?.strategy;
      const hint =
        declared === "RESTORE" || declared === "COMPENSATE"
          ? `Build it with defineRestoreTool() or defineCompensateTool(), ` +
            `or leave "reversal" out if the connected state is all a rollback has to restore.`
          : tool.reversal === undefined || tool.reversal === null
            ? `Build it with defineCompensateTool() or defineRestoreTool(), which declare the strategy, or take the function off.`
            : `Build it with defineRestoreTool(), defineCompensateTool() or defineEscalateTool().`;
      throw new Error(`Cannot register tool "${tool.name}": ${gap}. ${hint}`);
    }
    this.tools.set(tool.name, tool);
  }

  /**
   * Get all registered tools (for passing to the agent's tool definitions).
   */
  getTools(): MAPTool[] {
    return Array.from(this.tools.values());
  }

  // ─── State Management ───────────────────────────────────────────────────

  /**
   * Connect MAP to your environment's state.
   * getState: returns the current state (for snapshots)
   * setState: applies a state (for rollback)
   */
  connectState(
    getState: () => unknown,
    setState: (state: unknown) => void
  ): void {
    this.stateGetter = getState;
    this.stateSetter = setState;
  }

  // ─── Event Handling ─────────────────────────────────────────────────────

  /**
   * Subscribe to MAP events for real-time UI updates.
   */
  on(handler: MAPEventHandler): () => void {
    return this.ledger.on(handler);
  }

  // ─── Execution ──────────────────────────────────────────────────────────

  /**
   * Execute a single tool call through the MAP harness.
   */
  async execute(
    goal: string,
    toolName: string,
    input: Record<string, unknown>
  ): Promise<{
    entry: LedgerEntry;
    halted: boolean;
    corrected: boolean;
  }> {
    this.assertConnected();
    return executeAction(
      {
        goal,
        tools: this.tools,
        critic: this.critic,
        ledger: this.ledger,
        getState: this.stateGetter!,
        setState: this.stateSetter!,
        config: this.config,
      },
      toolName,
      input
    );
  }

  /**
   * Execute a sequence of tool calls through the MAP harness.
   * Each call is logged, critiqued, and rollback-ready.
   */
  async run(
    goal: string,
    actions: Array<{ tool: string; input: Record<string, unknown> }>
  ) {
    this.assertConnected();
    return executeSequence(
      {
        goal,
        tools: this.tools,
        critic: this.critic,
        ledger: this.ledger,
        getState: this.stateGetter!,
        setState: this.stateSetter!,
        config: this.config,
      },
      actions
    );
  }

  // ─── Rollback ───────────────────────────────────────────────────────────

  /**
   * Rollback to a specific ledger entry.
   *
   * Reverses that entry and every later entry still ACTIVE, newest first:
   * `tool.restore(capturedState)` for RESTORE entries and
   * `tool.compensate(input, output)` for COMPENSATE entries, against the
   * external systems they touched (e.g., Stripe, Salesforce). Then sets the
   * connected state back to what it was before the target entry's action,
   * logs the rollback itself to the ledger, and marks the entries
   * ROLLED_BACK.
   *
   * One rollback runs at a time: a second call while the first is still
   * running throws.
   *
   * If an entry cannot be reversed, this throws `RollbackError` and changes
   * nothing in the ledger or the connected state. If every reverser ran and
   * the state or the ledger could then not be written, it throws with phase
   * `"state"` or `"record"`, and a retry finishes it. Reversers that ran have
   * already changed the outside world; `error.reversed` lists every entry
   * whose reversal is done, in this attempt or an earlier one, and a retry
   * passes it as `options.skip` so that none runs twice. See `rollback.ts`
   * for the full semantics.
   */
  async rollbackTo(entryId: string, options?: RollbackOptions): Promise<{
    state: unknown;
    entriesReverted: number;
  }> {
    this.assertConnected();
    // The connected state is set back inside the rollback: after the
    // reversers, before the ledger records it.
    const result = await executeRollback(this.ledger, entryId, this.tools, options, this.stateSetter!);

    return {
      state: result.state,
      entriesReverted: result.entriesReverted,
    };
  }

  /**
   * Rollback to the last known safe point (before the most recent problem).
   * If that problem is a correction that could not be applied, the safe
   * point is before the action it was meant to fix.
   */
  async rollbackToSafe(options?: RollbackOptions): Promise<{
    state: unknown;
    entriesReverted: number;
  } | null> {
    // An entry still being written may yet be refused by the store: pick the
    // safe point from what the ledger holds once its writes are done.
    await this.ledger.settled();
    const safe = findSafePoint(this.ledger);
    if (!safe) return null;
    return this.rollbackTo(safe.id, options);
  }

  // ─── Ledger Access ──────────────────────────────────────────────────────

  /**
   * Get the full ledger for UI rendering.
   */
  getLedger(): readonly LedgerEntry[] {
    return this.ledger.getEntries();
  }

  /**
   * Export the full ledger as audit-ready JSON.
   */
  exportLedger() {
    return this.ledger.export();
  }

  /**
   * Verify the integrity of the ledger chain.
   * Returns true if no entries have been tampered with.
   */
  verifyIntegrity(): { valid: boolean; corruptedAt?: number } {
    return verifyChain(
      this.ledger.getEntries().map((e) => ({
        sequence: e.sequence,
        action: e.action,
        stateBefore: e.stateBefore,
        stateAfter: e.stateAfter,
        parentHash: e.parentHash,
        hash: e.hash,
        critic: e.critic,
      }))
    );
  }

  /**
   * Get session statistics.
   */
  getStats() {
    return this.ledger.getStats();
  }

  /**
   * Find the most recent problem entry.
   */
  getLastProblem(): LedgerEntry | undefined {
    return findLastProblem(this.ledger);
  }

  /**
   * Reset the session (clear ledger and state).
   */
  async reset(): Promise<void> {
    await this.ledger.clear();
  }

  // ─── Internal ───────────────────────────────────────────────────────────

  /** "ROLLBACK" is the tool name the ledger gives its own rollback entries. */
  private assertNameFree(name: string): void {
    if (name === "ROLLBACK") {
      throw new Error(
        `Cannot register a tool named "ROLLBACK": the ledger uses that name for the entries that record a rollback`
      );
    }
  }

  private assertConnected(): void {
    if (!this.stateGetter || !this.stateSetter) {
      throw new Error(
        "MAP: call connectState(getState, setState) before executing actions"
      );
    }
  }
}
