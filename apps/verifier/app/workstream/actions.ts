"use server";

// Verifying a workstream: several v0.2 ledgers and, optionally, a key set.
//
// Files arrive as bytes (base64), not as text the browser has already
// decoded: spec §12.1 refuses bytes that are not UTF-8 and a byte order
// mark, and a browser's text decoder would quietly repair the one and drop
// the other. Nothing is stored.

import { readJson, verifyWorkstream } from "@model-action-protocol/core/v2";
import type { KeySet, WorkstreamResult } from "@model-action-protocol/core/v2";

const MAX_FILES = 32;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;

export interface InFile {
  name: string;
  base64: string;
}

export interface FileRead {
  name: string;
  role: "ledger" | "keys";
  ledger?: string;
  records?: number;
  keys?: number;
}

export type WorkstreamResponse =
  | { ok: true; files: FileRead[]; ledgers: unknown[]; keysGiven: boolean; result: WorkstreamResult }
  | { ok: false; error: string; problems?: Array<{ name: string; problem: string }> };

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

export async function verifyWorkstreamAction(files: InFile[]): Promise<WorkstreamResponse> {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: "Add the ledger files of a workstream, and its key set if you have one." };
  }
  if (files.length > MAX_FILES) {
    return { ok: false, error: `That is ${files.length} files. The most this page takes is ${MAX_FILES}; the CLI takes any number.` };
  }

  const problems: Array<{ name: string; problem: string }> = [];
  const read: Array<{ name: string; value: unknown }> = [];
  let total = 0;
  for (const file of files) {
    const name = typeof file?.name === "string" && file.name.length > 0 ? file.name.slice(0, 200) : "(a file with no name)";
    if (typeof file?.base64 !== "string") {
      problems.push({ name, problem: "it arrived empty" });
      continue;
    }
    const bytes = Buffer.from(file.base64, "base64");
    total += bytes.length;
    if (bytes.length > MAX_FILE_BYTES) {
      problems.push({ name, problem: `it is ${(bytes.length / 1024 / 1024).toFixed(1)} MB, and this page takes 5 MB a file` });
      continue;
    }
    try {
      read.push({ name, value: readJson(new Uint8Array(bytes)) });
    } catch (error) {
      // Spec §12.1: a file that cannot be read gives no result for the workstream.
      problems.push({ name, problem: `it is not readable as MAP JSON (spec §12.1): ${(error as Error).message.replace(/^MAP: /, "")}` });
    }
  }
  if (total > MAX_TOTAL_BYTES) {
    return {
      ok: false,
      error: `The files come to ${(total / 1024 / 1024).toFixed(1)} MB, and this page takes 12 MB in all. The CLI has no such limit.`,
    };
  }

  const ledgers: unknown[] = [];
  const keyRows: unknown[] = [];
  const fileReads: FileRead[] = [];
  let keysGiven = false;
  for (const { name, value } of read) {
    if (isObj(value) && "records" in value) {
      ledgers.push(value);
      fileReads.push({
        name,
        role: "ledger",
        ledger: typeof value.ledger === "string" ? value.ledger : undefined,
        records: Array.isArray(value.records) ? value.records.length : undefined,
      });
    } else if (isObj(value) && Array.isArray(value.keys)) {
      keysGiven = true;
      keyRows.push(...value.keys);
      fileReads.push({ name, role: "keys", keys: value.keys.length });
    } else if (isObj(value) && Array.isArray(value.entries)) {
      problems.push({ name, problem: "it is a v0.1 ledger. Verify it on the main page; this page reads v0.2 ledgers" });
    } else {
      problems.push({ name, problem: 'it is neither a v0.2 ledger (an object with "records") nor a key set (an object with "keys")' });
    }
  }

  if (problems.length > 0) {
    return {
      ok: false,
      error:
        problems.length === 1
          ? "One file could not be used, so there is no result."
          : `${problems.length} files could not be used, so there is no result.`,
      problems,
    };
  }
  if (ledgers.length === 0) {
    return { ok: false, error: "There is a key set and no ledger. Add the ledger files." };
  }

  try {
    const keys = { keys: keyRows } as KeySet;
    const result = await verifyWorkstream(ledgers, keys);
    return { ok: true, files: fileReads, ledgers, keysGiven, result };
  } catch (error) {
    // The one thing a verifier refuses outright is a key set it cannot read (spec §7).
    const message = (error as Error).message.replace(/^MAP: /, "");
    return { ok: false, error: message.charAt(0).toUpperCase() + message.slice(1) };
  }
}
