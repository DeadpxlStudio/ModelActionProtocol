// =============================================================================
// `map verify` for v0.2: several ledgers, one key set, three results.
//
//   map verify hr.json finance.json payroll.json --keys keys.json
//
// Exit codes: 0 verified, 1 broken, 3 inconclusive, 2 the input could not be
// read. Inconclusive is not success: a script that gates on this command
// must not let it through as if it were.
// =============================================================================

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { readJson, verifyWorkstream } from "@model-action-protocol/core/v2";
import type { Finding, KeySet, KeySetRow, WorkstreamResult } from "@model-action-protocol/core/v2";
import { bold, dim, green, red, yellow } from "./tty.js";

export interface WorkstreamOptions {
  json?: boolean;
  /** Path of a key set file: the keys the caller trusts. */
  keys?: string;
  /** Also trust the keys each export embeds. They are the exporter's own claim. */
  trustEmbedded?: boolean;
}

export const EXIT = { verified: 0, broken: 1, unreadable: 2, inconclusive: 3 } as const;

/** True when a parsed file is a v0.2 export: records, not entries. */
export function isV2Export(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null) return false;
  const envelope = parsed as { version?: unknown; records?: unknown };
  return Array.isArray(envelope.records) || (typeof envelope.version === "string" && envelope.version.startsWith("0.2."));
}

/** Read a file the way the specification says a reader does (§12.1): its bytes, strictly. */
function readFile(path: string, what: string): unknown {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Error(`Could not read ${what} ${path}: ${(error as Error).message}`);
  }
  try {
    return readJson(bytes);
  } catch (error) {
    throw new Error(`Could not read ${what} ${path} as JSON: ${(error as Error).message.replace(/^MAP: /, "")}`);
  }
}

function keyRows(value: unknown, source: string): KeySetRow[] {
  const rows = (value as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(rows)) throw new Error(`${source} is not a key set: it has no "keys" array`);
  return rows as KeySetRow[];
}

export interface WorkstreamReport extends WorkstreamResult {
  /** Where the trusted keys came from. */
  keySources: string[];
}

export async function verifyFiles(paths: string[], options: WorkstreamOptions = {}): Promise<WorkstreamReport> {
  const exports = paths.map((path) => readFile(path, "ledger"));
  exports.forEach((exported, i) => {
    if (!isV2Export(exported)) {
      throw new Error(
        `${paths[i]} is not a v0.2 ledger export: it has no "records". A v0.1 ledger is verified on its own: map verify ${paths[i]}`
      );
    }
  });
  const keys: KeySet = { keys: [] };
  const keySources: string[] = [];
  if (options.keys !== undefined) {
    keys.keys.push(...keyRows(readFile(options.keys, "key set"), options.keys));
    keySources.push(options.keys);
  }
  if (options.trustEmbedded) {
    exports.forEach((exported, i) => {
      const embedded = (exported as { keys?: unknown } | null)?.keys;
      if (Array.isArray(embedded) && embedded.length > 0) {
        keys.keys.push(...(embedded as KeySetRow[]));
        keySources.push(`${paths[i]} (embedded: the exporter's own claim)`);
      }
    });
  }
  return { ...(await verifyWorkstream(exports, keys)), keySources };
}

export async function runVerifyWorkstream(paths: string[], options: WorkstreamOptions = {}): Promise<number> {
  let report: WorkstreamReport;
  try {
    report = await verifyFiles(paths, options);
  } catch (error) {
    const message = (error as Error).message;
    if (options.json) process.stdout.write(`${JSON.stringify({ result: "unreadable", error: message })}\n`);
    else process.stderr.write(`${red("✗")} ${message}\n`);
    return EXIT.unreadable;
  }
  process.stdout.write(options.json ? `${JSON.stringify(report)}\n` : humanReport(report, paths));
  return EXIT[report.result];
}

// ─── the report a person reads ──────────────────────────────────────────────

const MARK = { verified: green("✓"), broken: red("✗"), inconclusive: yellow("?") } as const;
const TITLE = {
  verified: bold(green("✓ Verified")),
  broken: bold(red("✗ Broken")),
  inconclusive: bold(yellow("? Inconclusive")),
} as const;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - text.length));

/** Findings as lines. Many findings of one check in one ledger are shown as one line with a count. */
function findingLines(findings: Finding[]): string[] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = `${finding.ledger}\u0000${finding.check}`;
    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }
  const width = Math.max(...findings.map((finding) => finding.ledger.length));
  const lines: string[] = [];
  for (const group of groups.values()) {
    const [first] = group;
    const place = (finding: Finding): string => (finding.sequence === undefined ? "" : `#${finding.sequence} `);
    if (group.length <= 3) {
      for (const finding of group) {
        lines.push(`    ${pad(finding.ledger, width)}  ${pad(finding.check, 11)}  ${place(finding)}${finding.message}`);
      }
    } else {
      lines.push(`    ${pad(first.ledger, width)}  ${pad(first.check, 11)}  ${group.length} records, the first: ${place(first)}${first.message}`);
    }
  }
  return lines;
}

/** The first few lines of a list, and how many were left out. `--json` has them all. */
function listed(rows: string[], most = 8): string[] {
  const shown = rows.slice(0, most).map((row) => `    ${row}`);
  if (rows.length > most) shown.push(`    ${dim(`and ${rows.length - most} more (--json lists them all)`)}`);
  return shown;
}

export function humanReport(report: WorkstreamReport, paths: string[]): string {
  const lines: string[] = [""];
  const records = report.ledgers.reduce((n, ledger) => n + ledger.records, 0);
  lines.push(
    `  ${TITLE[report.result]}  ${dim(`${plural(report.ledgers.length, "ledger")} · ${plural(records, "record")} · ${plural(report.signers.length, "signer")}`)}`
  );

  lines.push("", `  ${dim("ledgers")}`);
  const width = Math.max(...report.ledgers.map((ledger) => ledger.ledger.length));
  report.ledgers.forEach((ledger, i) => {
    lines.push(
      `    ${MARK[ledger.result]} ${pad(ledger.ledger, width)}  ${pad(plural(ledger.records, "record"), 11)}  ${pad(ledger.closed ? "closed" : "not closed", 10)}  ${dim(basename(paths[i] ?? ""))}`
    );
  });

  if (report.failures.length > 0) {
    lines.push("", `  ${bold(red("what failed"))}`, ...findingLines(report.failures));
  }
  if (report.unchecked.length > 0) {
    lines.push("", `  ${bold(yellow("what could not be checked"))}`, ...findingLines(report.unchecked));
  }

  if (report.roots.length > 0) {
    lines.push("", `  ${dim("authority starts with")}`);
    for (const root of report.roots) lines.push(`    ${root.signer} → ${root.to}  ${dim(`${root.ledger} #${root.sequence}`)}`);
  }
  if (report.handoffs.length > 0) {
    lines.push("", `  ${dim("handoffs")}`);
    const names = report.handoffs.map((handoff) => `${handoff.from} → ${handoff.to}`);
    const nameWidth = Math.max(...names.map((name) => name.length));
    report.handoffs.forEach((handoff, i) => lines.push(`    ${pad(names[i], nameWidth)}  ${handoff.state}`));
  }

  lines.push("", `  ${dim("ran with no person's review")}`);
  if (report.unreviewed.length === 0) lines.push(`    ${dim("nothing")}`);
  lines.push(...listed(report.unreviewed.map((action) => `${action.ledger} #${action.sequence}  ${action.tool}`)));

  if (report.untasked.length > 0) {
    lines.push("", `  ${dim("ran under no task, on the signer's own authority")}`);
    lines.push(...listed(report.untasked.map((action) => `${action.ledger} #${action.sequence}  ${action.tool}  ${dim(action.signer)}`)));
  }

  lines.push("", `  ${dim("keys")}`);
  const trusted = report.signers.filter((signer) => signer.trusted).length;
  if (report.keySources.length === 0) {
    lines.push(`    No key set was given, so no signature was checked. Pass ${bold("--keys <file>")}.`);
  } else {
    lines.push(`    ${trusted} of ${plural(report.signers.length, "signer")} in ${report.keySources.join(", ")}`);
    for (const signer of report.signers.filter((one) => !one.trusted)) {
      lines.push(`    ${yellow("not vouched for:")} ${signer.id} (${signer.type}), key ${signer.kid}`);
    }
  }
  if (report.notSupplied.length > 0) {
    lines.push("", `  ${dim("cited and not supplied")}`, `    ${report.notSupplied.join(", ")}`);
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}
