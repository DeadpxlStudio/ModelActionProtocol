import type { LedgerEntry, LedgerEntryStatus } from "./protocol.js";

/**
 * LedgerStore Interface
 *
 * Provides persistence for ledger entries. Implementations:
 * - In-memory (default): Simple array-based storage, not persistent.
 * - SQLite (`@model-action-protocol/core/sqlite`): Local file persistence
 *   for single-process use.
 * - PostgreSQL (`@model-action-protocol/core/postgres`): Multi-process
 *   deployments, with a session id per ledger.
 */
export interface LedgerStore {
  /** Append a new entry to the store */
  append(entry: LedgerEntry): Promise<void>;
  
  /** Retrieve all entries from the store */
  getEntries(): Promise<LedgerEntry[]>;
  
  /** Retrieve a single entry by ID */
  getEntry(id: string): Promise<LedgerEntry | undefined>;
  
  /** Update the status of an existing entry (e.g., mark as ROLLED_BACK) */
  updateStatus(id: string, status: LedgerEntryStatus): Promise<void>;
  
  /** Clear all entries from the store */
  clear(): Promise<void>;
}
