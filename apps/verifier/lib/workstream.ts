// =============================================================================
// The workstream view: lanes, edges and the answers of spec §10, derived from
// what the verifier read and what it found.
//
// Nothing here verifies anything. Verification is verifyWorkstream's, and it
// runs on the server (app/workstream/actions.ts). This file lays the records
// out, one lane per ledger, interleaved in the order their timestamps claim,
// and works out from the records as supplied what spec §10 calls derived
// state: what was reversed, what waits for approval, what a review covers,
// what can still be undone. When the workstream is broken, those answers rest
// on records that failed a check, and the page says so.
// =============================================================================

import type { Finding, HandoffState, Verdict, WorkstreamResult } from "@model-action-protocol/core/v2";

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const int = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export type Tone = "good" | "warn" | "bad" | "info";

/** One line of derived state about a record, and the record it points to, if any. */
export interface Fact {
  tone: Tone;
  text: string;
  cell?: string;
}

export interface Cell {
  id: string;
  lane: number;
  row: number;
  ledger: string;
  /** Index in the ledger's records; for a carried copy, the sequence its entry claims. */
  sequence: number;
  /** An entry kind, or MALFORMED for a record the verifier could not read, or MISSING for a place where a record should be. */
  kind: string;
  hash?: string;
  entry?: Obj;
  record?: unknown;
  /** Set when this is not a record of a supplied ledger but a copy another ledger carries (spec §3.7). */
  copy?: { carriedBy: string; cell: string };
  signer?: string;
  time?: string;
  summary: string;
  failures: Finding[];
  unchecked: Finding[];
  facts: Fact[];
}

export interface Lane {
  index: number;
  ledger: string;
  supplied: boolean;
  /** The agent that keeps the ledger: its most frequent signer of type agent. */
  keeper?: string;
  result?: Verdict;
  records: number;
  closed: boolean;
  /** Findings about the ledger as a whole. */
  failures: Finding[];
  unchecked: Finding[];
}

export type EdgeKind = "task" | "result" | "declined" | "asks" | "grants" | "contradicts";

export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
}

export interface Review {
  lane: number;
  cell: string;
  fromRow: number;
  toRow: number;
  reviewer: string;
  verdict: string;
  from: number;
  to: number;
}

export type UndoState = "can be undone" | "reversed" | "reversal failed" | "a person decides" | "no reversal recorded";

export interface UndoRow {
  cell: string;
  ledger: string;
  sequence: number;
  tool: string;
  strategy?: string;
  state: UndoState;
  by?: string;
}

export interface HandoffRow {
  cell?: string;
  ledger: string;
  sequence: number;
  from: string;
  to: string;
  state: HandoffState;
  root: boolean;
}

export interface View {
  lanes: Lane[];
  cells: Cell[];
  byId: Map<string, Cell>;
  /** Hash → the cell that holds it: a record of a supplied ledger, else a copy. */
  byHash: Map<string, string>;
  edges: Edge[];
  reviews: Review[];
  rows: number;
  handoffs: HandoffRow[];
  undo: UndoRow[];
  waiting: string[];
  approvals: Array<{ cell: string; decision: string; by: string; subject?: string; spentBy?: string }>;
  stats: {
    ledgers: number;
    notSupplied: number;
    records: number;
    signers: number;
    trusted: number;
    handoffs: number;
    closedHandoffs: number;
    ran: number;
    reviewed: number;
    undoable: number;
    waiting: number;
  };
}

const where = (ledger: string, sequence: number | undefined): string => `${ledger}#${sequence ?? "-"}`;

/** One line under the kind, saying what the record did. */
function summarize(kind: string, entry: Obj | undefined, seqOf: (hash: unknown) => number | undefined): string {
  const body = isObj(entry?.body) ? entry.body : {};
  switch (kind) {
    case "ACTION":
      return `${str(body.tool) ?? "?"} · ${str(body.outcome) ?? "?"}`;
    case "HANDOFF": {
      const to = isObj(body.to) ? str(body.to.id) : undefined;
      const scope = list(body.scope).length;
      return `to ${to ?? "?"} · ${scope} tool${scope === 1 ? "" : "s"}`;
    }
    case "ACCEPT":
      return body.as === "result" ? "takes the result" : body.as === "task" ? "takes the task" : "takes ?";
    case "RETURN":
      return `hands back · ${str(body.status) ?? "?"}`;
    case "APPROVAL": {
      const subject = seqOf(body.subject);
      return `${str(body.decision) ?? "?"}${subject === undefined ? "" : ` #${subject}`}`;
    }
    case "REVIEW":
      return `#${int(body.from) ?? "?"}–#${int(body.to) ?? "?"} · ${str(body.verdict) ?? "?"}`;
    case "ROLLBACK": {
      const reversed = list(body.reversed).length;
      return `reverses ${reversed}${isObj(body.failed) ? " · one failed" : ""}`;
    }
    case "HEAD":
      return body.final === true ? "closes the ledger" : "checkpoint";
    case "MALFORMED":
      return "not a well-formed record";
    case "MISSING":
      return "a record should be here";
    default:
      return kind;
  }
}

export function buildView(ledgers: unknown[], result: WorkstreamResult): View {
  // ── lanes: the ledgers supplied, then those cited and not supplied ────────
  const lanes: Lane[] = [];
  const laneCells: Cell[][] = [];
  const seenIds = new Map<string, number>();
  const ledgerResults = new Map(result.ledgers.map((one) => [one.ledger, one]));

  const findingsAt = new Map<string, { failures: Finding[]; unchecked: Finding[] }>();
  const bucket = (finding: Finding) => {
    const key = where(finding.ledger, finding.sequence);
    let found = findingsAt.get(key);
    if (found === undefined) findingsAt.set(key, (found = { failures: [], unchecked: [] }));
    return found;
  };
  for (const finding of result.failures) bucket(finding).failures.push(finding);
  for (const finding of result.unchecked) bucket(finding).unchecked.push(finding);
  const at = (ledger: string, sequence: number | undefined) => findingsAt.get(where(ledger, sequence)) ?? { failures: [], unchecked: [] };

  const hashIndex = new Map<string, Cell>(); // hash → a cell of a supplied ledger
  const copyIndex = new Map<string, Cell>(); // hash → a copy cell in a lane not supplied

  for (const exported of ledgers) {
    const envelope = isObj(exported) ? exported : {};
    const named = str(envelope.ledger) ?? "(no ledger id)";
    const repeat = seenIds.get(named) ?? 0;
    seenIds.set(named, repeat + 1);
    const index = lanes.length;
    const own = ledgerResults.get(named);
    const cells: Cell[] = [];
    const records = list(envelope.records);
    records.forEach((record, sequence) => {
      const entry = isObj(record) && isObj(record.entry) ? record.entry : undefined;
      const kind = entry !== undefined && typeof entry.kind === "string" ? entry.kind : "MALFORMED";
      const hash = isObj(record) ? str(record.hash) : undefined;
      const found = at(named, sequence);
      const cell: Cell = {
        id: `${index}:${sequence}`,
        lane: index,
        row: 0,
        ledger: named,
        sequence,
        kind,
        hash,
        entry,
        record,
        signer: isObj(entry?.actor) ? str(entry.actor.id) : undefined,
        time: str(entry?.timestamp),
        summary: "",
        failures: found.failures,
        unchecked: found.unchecked,
        facts: [],
      };
      cells.push(cell);
      if (hash !== undefined && !hashIndex.has(hash)) hashIndex.set(hash, cell);
    });
    // Findings at a place past the last record: where the ledger should hold a record and does not.
    const tail = [...result.failures, ...result.unchecked]
      .filter((finding) => finding.ledger === named && finding.sequence !== undefined && finding.sequence >= records.length)
      .map((finding) => finding.sequence as number);
    for (const sequence of [...new Set(tail)].sort((a, b) => a - b)) {
      const found = at(named, sequence);
      cells.push({
        id: `${index}:${sequence}`,
        lane: index,
        row: 0,
        ledger: named,
        sequence,
        kind: "MISSING",
        summary: "",
        failures: found.failures,
        unchecked: found.unchecked,
        facts: [],
      });
    }
    const signers = new Map<string, number>();
    for (const cell of cells) {
      const actor = isObj(cell.entry?.actor) ? cell.entry.actor : undefined;
      if (actor?.type === "agent" && typeof actor.id === "string") signers.set(actor.id, (signers.get(actor.id) ?? 0) + 1);
    }
    const keeper = [...signers.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const whole = at(named, undefined);
    lanes.push({
      index,
      ledger: repeat === 0 ? named : `${named} (again)`,
      supplied: true,
      keeper,
      result: own?.result,
      records: records.length,
      closed: own?.closed ?? false,
      failures: whole.failures,
      unchecked: whole.unchecked,
    });
    laneCells.push(cells);
  }

  for (const named of result.notSupplied) {
    const index = lanes.length;
    const whole = at(named, undefined);
    lanes.push({ index, ledger: named, supplied: false, records: 0, closed: false, failures: whole.failures, unchecked: whole.unchecked });
    laneCells.push([]);
  }
  const ghostLane = new Map(lanes.filter((lane) => !lane.supplied).map((lane) => [lane.ledger, lane.index]));
  // Places where a supplied ledger should hold a record and does not.
  const holes = new Map<string, Cell>();
  for (const cells of laneCells) for (const cell of cells) if (cell.kind === "MISSING") holes.set(where(cell.ledger, cell.sequence), cell);

  // Copies carried by the records supplied (spec §3.7, §9.2): of records of a ledger that was not supplied,
  // and of records a supplied ledger should hold and does not.
  for (const cells of laneCells) {
    for (const carrier of [...cells]) {
      const content = isObj(carrier.record) && isObj(carrier.record.content) ? carrier.record.content : undefined;
      for (const copy of list(content?.cited)) {
        if (!isObj(copy) || !isObj(copy.entry)) continue;
        const hash = str(copy.hash);
        if (hash === undefined || copyIndex.has(hash)) continue;
        const sequence = int(copy.entry.sequence) ?? 0;
        const hole = holes.get(where(str(copy.entry.ledger) ?? "", sequence));
        if (hole !== undefined && hole.copy === undefined && !hashIndex.has(hash)) {
          Object.assign(hole, {
            kind: typeof copy.entry.kind === "string" ? copy.entry.kind : "MALFORMED",
            hash,
            entry: copy.entry,
            record: copy,
            copy: { carriedBy: `${carrier.ledger} #${carrier.sequence}`, cell: carrier.id },
            signer: isObj(copy.entry.actor) ? str(copy.entry.actor.id) : undefined,
            time: str(copy.entry.timestamp),
          });
          copyIndex.set(hash, hole);
          continue;
        }
        const lane = ghostLane.get(str(copy.entry.ledger) ?? "");
        if (lane === undefined) continue;
        const cell: Cell = {
          id: `copy:${hash}`,
          lane,
          row: 0,
          ledger: lanes[lane].ledger,
          sequence,
          kind: typeof copy.entry.kind === "string" ? copy.entry.kind : "MALFORMED",
          hash,
          entry: copy.entry,
          record: copy,
          copy: { carriedBy: `${carrier.ledger} #${carrier.sequence}`, cell: carrier.id },
          signer: isObj(copy.entry.actor) ? str(copy.entry.actor.id) : undefined,
          time: str(copy.entry.timestamp),
          summary: "",
          failures: [],
          unchecked: [],
          facts: [],
        };
        copyIndex.set(hash, cell);
        laneCells[lane].push(cell);
      }
    }
  }
  for (const lane of lanes) if (!lane.supplied) laneCells[lane.index].sort((a, b) => a.sequence - b.sequence);

  // ── rows: each lane in its own order, interleaved by the time each record claims ─
  const sortKey = new Map<Cell, string>();
  for (const cells of laneCells) {
    let last = "";
    for (const cell of cells) {
      if (cell.time !== undefined) last = cell.time;
      sortKey.set(cell, last);
    }
  }
  const heads = laneCells.map(() => 0);
  let rows = 0;
  for (;;) {
    let best = -1;
    for (let i = 0; i < laneCells.length; i++) {
      if (heads[i] >= laneCells[i].length) continue;
      if (best === -1 || (sortKey.get(laneCells[i][heads[i]]) ?? "") < (sortKey.get(laneCells[best][heads[best]]) ?? "")) best = i;
    }
    if (best === -1) break;
    laneCells[best][heads[best]++].row = rows++;
  }

  const cells = laneCells.flat().sort((a, b) => a.row - b.row);
  const byId = new Map(cells.map((cell) => [cell.id, cell]));
  const find = (hash: unknown): Cell | undefined => {
    const key = str(hash);
    return key === undefined ? undefined : (hashIndex.get(key) ?? copyIndex.get(key));
  };
  for (const cell of cells) {
    cell.summary = summarize(cell.kind, cell.entry, (hash) => {
      const found = find(hash);
      return found !== undefined && found.lane === cell.lane ? found.sequence : undefined;
    });
  }

  // ── what the records say about each other (spec §10) ──────────────────────
  const approvalOf = new Map<string, Cell>(); // held action → the APPROVAL that decides it
  const spentBy = new Map<string, Cell>(); // APPROVAL → the action that runs on it
  const reversedBy = new Map<string, { rollback: Cell; strategy?: string }>();
  const failedIn = new Map<string, Cell>();
  for (const cell of cells) {
    if (cell.copy !== undefined || cell.entry === undefined) continue;
    const body = isObj(cell.entry.body) ? cell.entry.body : {};
    const intent = isObj(cell.entry.intent) ? cell.entry.intent : {};
    if (cell.kind === "APPROVAL") {
      const subject = str(body.subject);
      if (subject !== undefined && !approvalOf.has(subject)) approvalOf.set(subject, cell);
    } else if (cell.kind === "ACTION" && typeof intent.grantRef === "string" && !spentBy.has(intent.grantRef)) {
      spentBy.set(intent.grantRef, cell);
    } else if (cell.kind === "ROLLBACK") {
      for (const row of list(body.reversed)) {
        if (isObj(row) && typeof row.entry === "string") reversedBy.set(row.entry, { rollback: cell, strategy: str(row.strategy) });
      }
      if (isObj(body.failed) && typeof body.failed.entry === "string") failedIn.set(body.failed.entry, cell);
    }
  }

  const unreviewed = new Set(result.unreviewed.map((one) => where(one.ledger, one.sequence)));
  const untasked = new Set(result.untasked.map((one) => where(one.ledger, one.sequence)));
  const handoffState = new Map(result.handoffs.map((one) => [one.hash, one.state]));
  const roots = new Set(result.roots.map((one) => one.hash));

  const undo: UndoRow[] = [];
  const waiting: string[] = [];
  const approvals: View["approvals"] = [];

  for (const cell of cells) {
    const { entry, hash } = cell;
    if (entry === undefined) continue;
    const body = isObj(entry.body) ? entry.body : {};
    const intent = isObj(entry.intent) ? entry.intent : {};
    const facts = cell.facts;
    if (cell.copy !== undefined) {
      facts.push({ tone: "info", text: `a copy, carried by ${cell.copy.carriedBy}`, cell: cell.copy.cell });
      continue;
    }
    switch (cell.kind) {
      case "ACTION": {
        const outcome = str(body.outcome);
        const strategy = isObj(body.reversal) ? str(body.reversal.strategy) : undefined;
        if (typeof intent.grantRef === "string") {
          const grant = find(intent.grantRef);
          facts.push({ tone: "good", text: grant ? `runs on approval #${grant.sequence}` : "names an approval", cell: grant?.id });
        }
        if (outcome === "held") {
          const decision = hash !== undefined ? approvalOf.get(hash) : undefined;
          if (decision === undefined) {
            facts.push({ tone: "warn", text: "waiting for approval" });
            waiting.push(cell.id);
          } else {
            const decided = isObj(decision.entry?.body) ? str(decision.entry.body.decision) : undefined;
            facts.push({
              tone: decided === "approved" ? "good" : "bad",
              text: `${decided ?? "decided"} by ${decision.signer ?? "?"}`,
              cell: decision.id,
            });
          }
          break;
        }
        if (unreviewed.has(where(cell.ledger, cell.sequence))) facts.push({ tone: "warn", text: "no review covers it" });
        if (untasked.has(where(cell.ledger, cell.sequence))) facts.push({ tone: "warn", text: "ran under no task" });
        const critic = isObj(body.critic) ? str(body.critic.verdict) : undefined;
        if (critic === "FLAGGED" || critic === "CORRECTED") facts.push({ tone: "warn", text: `critic: ${critic.toLowerCase()}` });
        if (outcome !== "executed") break;
        const reversed = hash !== undefined ? reversedBy.get(hash) : undefined;
        const failed = hash !== undefined ? failedIn.get(hash) : undefined;
        let state: UndoState;
        let by: string | undefined;
        if (reversed !== undefined) {
          state = "reversed";
          by = reversed.rollback.id;
          facts.push({ tone: "info", text: `reversed by #${reversed.rollback.sequence}`, cell: by });
        } else if (failed !== undefined) {
          state = "reversal failed";
          by = failed.id;
          facts.push({ tone: "bad", text: `reversal failed in #${failed.sequence}`, cell: by });
        } else if (strategy === "RESTORE" || strategy === "COMPENSATE") {
          state = "can be undone";
          facts.push({ tone: "info", text: `can be undone (${strategy.toLowerCase()})` });
        } else if (strategy === "ESCALATE") {
          state = "a person decides";
        } else {
          state = "no reversal recorded";
        }
        undo.push({ cell: cell.id, ledger: cell.ledger, sequence: cell.sequence, tool: str(body.tool) ?? "?", strategy, state, by });
        break;
      }
      case "HANDOFF": {
        if (hash !== undefined && roots.has(hash)) facts.push({ tone: "info", text: "a root: authority starts here" });
        const state = hash !== undefined ? handoffState.get(hash) : undefined;
        if (state !== undefined) facts.push({ tone: state === "closed" ? "good" : state === "declined" ? "info" : "warn", text: state });
        break;
      }
      case "APPROVAL": {
        const decision = str(body.decision) ?? "?";
        const subject = find(body.subject);
        const spent = hash !== undefined ? spentBy.get(hash) : undefined;
        if (spent !== undefined) facts.push({ tone: "good", text: `spent by #${spent.sequence}`, cell: spent.id });
        approvals.push({ cell: cell.id, decision, by: cell.signer ?? "?", subject: subject?.id, spentBy: spent?.id });
        break;
      }
      case "HEAD":
        if (body.final === true) facts.push({ tone: "info", text: "nothing may follow" });
        break;
    }
  }

  // ── edges ─────────────────────────────────────────────────────────────────
  const edges: Edge[] = [];
  // Each place in a supplied ledger, as supplied: what a copy that claims the place is set against.
  const places = new Map<string, Cell>();
  for (const cell of cells) if (cell.copy === undefined && lanes[cell.lane]?.supplied) places.set(where(cell.ledger, cell.sequence), cell);
  // A record that cites an entry nobody holds, and carries a copy of it: the copy claims a place in its ledger,
  // and the ledger as supplied holds something else there.
  const contradicts = (cell: Cell, hash: unknown) => {
    if (typeof hash !== "string" || find(hash) !== undefined) return;
    const content = isObj(cell.record) && isObj(cell.record.content) ? cell.record.content : undefined;
    const copy = list(content?.cited).find((one) => isObj(one) && one.hash === hash && isObj(one.entry));
    if (!isObj(copy) || !isObj(copy.entry)) return;
    const place = places.get(where(str(copy.entry.ledger) ?? "", int(copy.entry.sequence) ?? -1));
    if (place !== undefined && place.id !== cell.id) edges.push({ from: place.id, to: cell.id, kind: "contradicts" });
  };
  for (const cell of cells) {
    const body = isObj(cell.entry?.body) ? cell.entry.body : undefined;
    if (body === undefined || cell.copy !== undefined) continue;
    if (cell.kind === "ACCEPT") {
      const source = find(body.accepts);
      if (source !== undefined) edges.push({ from: source.id, to: cell.id, kind: body.as === "result" ? "result" : "task" });
      else contradicts(cell, body.accepts);
    } else if (cell.kind === "RETURN" && body.status === "declined") {
      const source = find(body.handoff);
      if (source !== undefined) edges.push({ from: source.id, to: cell.id, kind: "declined" });
      else contradicts(cell, body.handoff);
    } else if (cell.kind === "APPROVAL") {
      const subject = find(body.subject);
      if (subject !== undefined && subject.lane === cell.lane) edges.push({ from: subject.id, to: cell.id, kind: "asks" });
    } else if (cell.kind === "ACTION") {
      const intent = isObj(cell.entry?.intent) ? cell.entry.intent : {};
      const grant = find(intent.grantRef);
      if (grant !== undefined && grant.lane === cell.lane) edges.push({ from: grant.id, to: cell.id, kind: "grants" });
    }
  }

  // ── reviews: the range each one covers, in its own lane ──────────────────
  const reviews: Review[] = [];
  for (const cell of cells) {
    if (cell.kind !== "REVIEW" || cell.copy !== undefined || cell.entry === undefined) continue;
    const body = isObj(cell.entry.body) ? cell.entry.body : {};
    const from = int(body.from);
    const to = int(body.to);
    if (from === undefined || to === undefined || to < from) continue;
    const covered = laneCells[cell.lane].filter(
      (one) => one.copy === undefined && one.kind !== "MISSING" && one.sequence >= from && one.sequence <= to,
    );
    if (covered.length === 0) continue;
    reviews.push({
      lane: cell.lane,
      cell: cell.id,
      fromRow: Math.min(...covered.map((one) => one.row)),
      toRow: Math.max(...covered.map((one) => one.row)),
      reviewer: cell.signer ?? "?",
      verdict: str(body.verdict) ?? "?",
      from,
      to,
    });
  }

  const handoffs: HandoffRow[] = result.handoffs.map((one) => ({
    cell: hashIndex.get(one.hash)?.id ?? copyIndex.get(one.hash)?.id,
    ledger: one.ledger,
    sequence: one.sequence,
    from: one.from,
    to: one.to,
    state: one.state,
    root: roots.has(one.hash),
  }));

  const ran = cells.filter(
    (cell) => cell.copy === undefined && cell.kind === "ACTION" && isObj(cell.entry?.body) && cell.entry.body.outcome !== "held",
  ).length;

  const byHash = new Map<string, string>();
  for (const [hash, cell] of copyIndex) byHash.set(hash, cell.id);
  for (const [hash, cell] of hashIndex) byHash.set(hash, cell.id);

  return {
    lanes,
    cells,
    byId,
    byHash,
    edges,
    reviews,
    rows,
    handoffs,
    undo,
    waiting,
    approvals,
    stats: {
      ledgers: lanes.filter((lane) => lane.supplied).length,
      notSupplied: result.notSupplied.length,
      records: cells.filter((cell) => cell.copy === undefined && cell.kind !== "MISSING").length,
      signers: result.signers.length,
      trusted: result.signers.filter((one) => one.trusted).length,
      handoffs: result.handoffs.length,
      closedHandoffs: result.handoffs.filter((one) => one.state === "closed").length,
      ran,
      reviewed: Math.max(0, ran - result.unreviewed.length),
      undoable: undo.filter((row) => row.state === "can be undone").length,
      waiting: waiting.length,
    },
  };
}

/** A hash, short enough to read, long enough to tell apart. */
export const short = (hash: string | undefined): string => (hash === undefined ? "—" : `${hash.slice(0, 8)}…${hash.slice(-4)}`);
