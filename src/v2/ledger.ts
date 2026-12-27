// =============================================================================
// MAP v0.2 — writing a signed ledger (spec/SPEC-v0.2-draft.md §3, §4)
//
// A SignedLedger is an append-only list of records. Nothing in it is ever
// rewritten: a rollback, an approval and a review are new entries, and what
// v0.1 kept in `status` and `approval` is derived from them.
//
// A ledger may be written by more than one signer. An approval is an entry
// the approver signs, appended to the ledger of the action it allows.
// =============================================================================

import {
  GENESIS_HASH,
  MAP_V2_VERSION,
  digest,
  seal,
  shapeProblems,
  timestampNow,
} from "./record.js";
import type {
  Content,
  EntryOf,
  Intent,
  KeySetRow,
  Kind,
  LedgerExportV2,
  Ref,
  SignedRecord,
  Signer,
} from "./record.js";

/** A record of another ledger, and how much of that ledger the citing actor had seen. */
export interface Source {
  /** The record being cited. */
  record: SignedRecord;
  /**
   * The newest record of its ledger the citing actor had seen. A copy of it
   * travels with the citing entry, so that a later rewrite of that ledger
   * shows as that ledger's break and not as this one's (§9.2).
   */
  head?: SignedRecord;
}

/** The task an entry belongs to: the HANDOFF it works under. */
export type Task = SignedRecord<"HANDOFF">;

interface Draft<K extends Kind> {
  kind: K;
  body: EntryOf<K>["body"];
  intent?: Intent;
  lineage?: string[];
  refs?: Ref[];
  content?: Content;
  ext?: Record<string, unknown>;
  /** Override the clock. It is still never earlier than the parent's. */
  timestamp?: string;
}

export interface ActionInput {
  tool: string;
  input: unknown;
  /** Leave out when the tool returned no value. */
  output?: unknown;
  outcome?: "executed" | "failed" | "held";
  /** The state before and after, as the application sees it. */
  before: unknown;
  after?: unknown;
  reversal?: { strategy: "COMPENSATE" | "RESTORE" | "ESCALATE"; captured?: unknown };
  critic?: {
    verdict: "PASS" | "CORRECTED" | "FLAGGED";
    reason: string;
    model?: string;
    correction?: { tool: string; input: unknown };
  };
  /** The earlier action in this ledger that this one corrects. */
  corrects?: SignedRecord<"ACTION">;
  /** The handoff this action works under. */
  task?: Task;
  /** The approval that allows it. */
  approval?: SignedRecord<"APPROVAL">;
  goal?: string;
  /** What the actor was shown when it decided. */
  shown?: unknown[];
  /** Commit to the values without carrying them. */
  withhold?: boolean;
}

export class SignedLedger {
  readonly id: string;
  private readonly records: SignedRecord[] = [];
  private readonly clock: () => string;
  /** Settles when the append in progress, and every one queued behind it, is done. */
  private turn: Promise<unknown> = Promise.resolve();

  /**
   * `clock` returns the time as §3.2 writes it. It is there for fixtures
   * and tests, which need the same bytes on every run.
   */
  constructor(id: string = crypto.randomUUID(), clock: () => string = timestampNow) {
    this.id = id;
    this.clock = clock;
  }

  /** Load a ledger from its export. The records are taken as they are. */
  static from(exported: LedgerExportV2, clock?: () => string): SignedLedger {
    const ledger = new SignedLedger(exported.ledger, clock);
    ledger.records.push(...exported.records);
    return ledger;
  }

  getRecords(): readonly SignedRecord[] {
    return this.records;
  }

  /** Hash of the newest record, or undefined for an empty ledger. */
  get head(): string | undefined {
    return this.newest?.hash;
  }

  /** The newest record: what another ledger passes as `head` when it cites this one. */
  get newest(): SignedRecord | undefined {
    return this.records[this.records.length - 1];
  }

  get closed(): boolean {
    const last = this.records[this.records.length - 1];
    return last !== undefined && last.entry.kind === "HEAD" && last.entry.body.final === true;
  }

  export(keys?: KeySetRow[]): LedgerExportV2 {
    const exported: LedgerExportV2 = {
      protocol: "map",
      version: MAP_V2_VERSION,
      ledger: this.id,
      records: [...this.records],
    };
    if (keys !== undefined) exported.keys = keys;
    return exported;
  }

  // ─── the one way in ───────────────────────────────────────────────────────

  /**
   * Sign an entry and append it. Sequence, parent hash, ledger id and
   * timestamp are filled in here; the entry is checked against §3 and §4
   * before it is signed, so a malformed entry is never written.
   *
   * Appends take turns, in the order they were asked for. Signing is
   * asynchronous: without turns, two appends started together would both
   * read the same parent and write the same sequence. An append that fails
   * rejects for its caller and does not hold up the ones behind it.
   */
  append<K extends Kind>(signer: Signer, draft: Draft<K>): Promise<SignedRecord<K>> {
    const mine = this.turn.then(() => this.appendInTurn(signer, draft));
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  private async appendInTurn<K extends Kind>(signer: Signer, draft: Draft<K>): Promise<SignedRecord<K>> {
    if (this.closed) {
      throw new Error(`MAP: ledger ${this.id} is closed`);
    }
    const parent = this.records[this.records.length - 1];
    const now = draft.timestamp ?? this.clock();

    const entry: Record<string, unknown> = {
      v: "0.2",
      ledger: this.id,
      sequence: this.records.length,
      parentHash: parent?.hash ?? GENESIS_HASH,
      // §3.2 — never earlier than the parent's
      timestamp: parent !== undefined && now < parent.entry.timestamp ? parent.entry.timestamp : now,
      kind: draft.kind,
      actor: signer.actor,
      lineage: draft.lineage ?? [signer.actor.id],
      body: draft.body,
    };
    if (draft.intent !== undefined && Object.keys(draft.intent).length > 0) entry.intent = draft.intent;
    if (draft.refs !== undefined && draft.refs.length > 0) entry.refs = draft.refs;
    if (draft.ext !== undefined) entry.ext = draft.ext;

    const problems = shapeProblems(entry);
    if (problems.length > 0) {
      throw new Error(`MAP: malformed ${draft.kind} entry: ${problems.join("; ")}`);
    }

    const record = await seal(entry as unknown as EntryOf<K>, signer, draft.content);
    this.records.push(record);
    return record;
  }

  // ─── helpers, one per kind ────────────────────────────────────────────────

  /** What every entry made under a task carries: the task, its lineage, where it lives. */
  private under(signer: Signer, task: Task | undefined): { intent: Intent; lineage: string[]; refs: Ref[] } {
    if (task === undefined) {
      return { intent: {}, lineage: [signer.actor.id], refs: [] };
    }
    return {
      intent: { taskRef: task.hash },
      lineage: [...task.entry.lineage, signer.actor.id],
      refs: this.refsFor([{ record: task }]),
    };
  }

  /** A `refs` row for each cited record that lives in another ledger. */
  private refsFor(sources: Source[]): Ref[] {
    const rows: Ref[] = [];
    for (const { record, head } of sources) {
      if (record.entry.ledger === this.id) continue;
      if (rows.some((row) => row.entryHash === record.hash)) continue;
      const row: Ref = { ledger: record.entry.ledger, entryHash: record.hash };
      if (head !== undefined) {
        if (head.entry.ledger !== record.entry.ledger || head.entry.sequence < record.entry.sequence) {
          throw new Error("MAP: a head is a record of the cited ledger, at or after the record cited");
        }
        row.head = head.hash;
      }
      rows.push(row);
    }
    return rows;
  }

  /** Copies of the other ledgers' records an entry cites or records as a head. */
  private carry(sources: Source[]): Content | undefined {
    const cited: SignedRecord[] = [];
    for (const { record, head } of sources) {
      if (record.entry.ledger === this.id) continue;
      for (const copy of head === undefined ? [record] : [record, head]) {
        if (!cited.some((seen) => seen.hash === copy.hash)) cited.push(bare(copy));
      }
    }
    return cited.length > 0 ? { cited } : undefined;
  }

  /** Record a tool call. */
  async action(signer: Signer, action: ActionInput): Promise<SignedRecord<"ACTION">> {
    const outcome = action.outcome ?? "executed";
    const after = outcome === "held" || !("after" in action) ? action.before : action.after;
    const values: Record<string, unknown> = {};
    const commit = (value: unknown): string => {
      const hash = digest(value);
      if (!action.withhold) values[hash] = value;
      return hash;
    };

    const body: EntryOf<"ACTION">["body"] = {
      tool: action.tool,
      input: commit(action.input),
      outcome,
      stateBefore: commit(action.before),
      stateAfter: commit(after),
    };
    if (outcome !== "held" && "output" in action && action.output !== undefined) {
      body.output = commit(action.output);
    }
    if (action.reversal !== undefined) {
      body.reversal = { strategy: action.reversal.strategy };
      if (action.reversal.captured !== undefined) body.reversal.captured = commit(action.reversal.captured);
    }
    if (action.critic !== undefined) {
      body.critic = { verdict: action.critic.verdict, reason: action.critic.reason };
      if (action.critic.model !== undefined) body.critic.model = action.critic.model;
      if (action.critic.correction !== undefined) {
        body.critic.correction = {
          tool: action.critic.correction.tool,
          input: commit(action.critic.correction.input),
        };
      }
    }
    if (action.corrects !== undefined) body.corrects = action.corrects.hash;

    const { intent, lineage, refs } = this.under(signer, action.task);
    if (action.goal !== undefined) intent.goal = action.goal;
    if (action.approval !== undefined) intent.grantRef = action.approval.hash;
    if (action.shown !== undefined) intent.inputDigests = action.shown.map(commit);

    return this.append(signer, {
      kind: "ACTION",
      body,
      intent,
      lineage,
      refs,
      content: action.withhold ? undefined : { values },
    });
  }

  /** Hand a task to another actor. `under` is the task this actor is itself working on. */
  async handoff(
    signer: Signer,
    handoff: {
      to: { id: string; kid?: string };
      task: unknown;
      scope: string[];
      approval?: string[];
      expires?: string;
      under?: Task;
      goal?: string;
      withhold?: boolean;
    }
  ): Promise<SignedRecord<"HANDOFF">> {
    const taskDigest = digest(handoff.task);
    const body: EntryOf<"HANDOFF">["body"] = { to: handoff.to, task: taskDigest, scope: handoff.scope };
    if (handoff.approval !== undefined) body.approval = handoff.approval;
    if (handoff.expires !== undefined) body.expires = handoff.expires;

    const { intent, lineage, refs } = this.under(signer, handoff.under);
    if (handoff.goal !== undefined) intent.goal = handoff.goal;

    return this.append(signer, {
      kind: "HANDOFF",
      body,
      intent,
      lineage,
      refs,
      content: handoff.withhold ? undefined : { values: { [taskDigest]: handoff.task } },
    });
  }

  /** Take a task this actor was handed. The handoff travels with the entry as proof. */
  async accept(signer: Signer, source: Source & { record: Task }): Promise<SignedRecord<"ACCEPT">> {
    const task = source.record;
    return this.append(signer, {
      kind: "ACCEPT",
      body: { accepts: task.hash, as: "task" },
      intent: { taskRef: task.hash },
      lineage: [...task.entry.lineage, signer.actor.id],
      refs: this.refsFor([source]),
      content: this.carry([source]),
    });
  }

  /** Hand a task back. */
  async return(
    signer: Signer,
    task: Task,
    answer: { status: "completed" | "failed" | "declined"; result?: unknown; withhold?: boolean }
  ): Promise<SignedRecord<"RETURN">> {
    const body: EntryOf<"RETURN">["body"] = { handoff: task.hash, status: answer.status };
    const content: Content = {};
    if (answer.result !== undefined) {
      body.result = digest(answer.result);
      if (!answer.withhold) content.values = { [body.result]: answer.result };
    }
    const { intent, lineage, refs } = this.under(signer, task);
    return this.append(signer, { kind: "RETURN", body, intent, lineage, refs, content });
  }

  /**
   * Take delivery of a result. `handoff` is this actor's own HANDOFF that the
   * RETURN answers; the entry belongs to the task that handoff was made under.
   */
  async acceptResult(
    signer: Signer,
    source: Source & { record: SignedRecord<"RETURN"> },
    handoff: Task
  ): Promise<SignedRecord<"ACCEPT">> {
    const intent: Intent = {};
    if (handoff.entry.intent?.taskRef !== undefined) intent.taskRef = handoff.entry.intent.taskRef;
    return this.append(signer, {
      kind: "ACCEPT",
      body: { accepts: source.record.hash, as: "result" },
      intent,
      lineage: [...handoff.entry.lineage],
      // the parent task's row is carried over from the handoff, so the
      // citation of taskRef still says where it lives
      refs: [...(handoff.entry.refs ?? []).filter((row) => row.entryHash === intent.taskRef), ...this.refsFor([source])],
      content: this.carry([source]),
    });
  }

  /** A human decides on a held action. Signed by the human, appended here. */
  async approve(
    signer: Signer,
    held: SignedRecord<"ACTION">,
    decision: "approved" | "rejected",
    note?: string
  ): Promise<SignedRecord<"APPROVAL">> {
    const body: EntryOf<"APPROVAL">["body"] = { subject: held.hash, decision };
    if (note !== undefined) body.note = note;
    return this.append(signer, { kind: "APPROVAL", body });
  }

  /** A human attests to having looked at entries `from` through `to` of this ledger. */
  async review(
    signer: Signer,
    range: { from: number; to: number; verdict: "accepted" | "disputed"; note?: string }
  ): Promise<SignedRecord<"REVIEW">> {
    const last = this.records[range.to];
    if (last === undefined) throw new Error(`MAP: ledger ${this.id} has no entry ${range.to}`);
    const body: EntryOf<"REVIEW">["body"] = {
      from: range.from,
      to: range.to,
      toHash: last.hash,
      verdict: range.verdict,
    };
    if (range.note !== undefined) body.note = range.note;
    return this.append(signer, { kind: "REVIEW", body });
  }

  /** Record the reversals that ran. A rollback that failed part-way is recorded too. */
  async rollback(
    signer: Signer,
    rollback: {
      target: SignedRecord;
      reversed: Array<{ entry: SignedRecord<"ACTION">; strategy: "RESTORE" | "COMPENSATE"; result?: unknown }>;
      failed?: { entry: SignedRecord<"ACTION">; reason: string };
      after: unknown;
      task?: Task;
      withhold?: boolean;
    }
  ): Promise<SignedRecord<"ROLLBACK">> {
    const values: Record<string, unknown> = {};
    const commit = (value: unknown): string => {
      const hash = digest(value);
      if (!rollback.withhold) values[hash] = value;
      return hash;
    };
    const body: EntryOf<"ROLLBACK">["body"] = {
      target: rollback.target.hash,
      reversed: rollback.reversed.map(({ entry, strategy, result }) =>
        result === undefined ? { entry: entry.hash, strategy } : { entry: entry.hash, strategy, result: commit(result) }
      ),
      stateAfter: commit(rollback.after),
    };
    if (rollback.failed !== undefined) {
      body.failed = { entry: rollback.failed.entry.hash, reason: rollback.failed.reason };
    }
    const { intent, lineage, refs } = this.under(signer, rollback.task);
    return this.append(signer, {
      kind: "ROLLBACK",
      body,
      intent,
      lineage,
      refs,
      content: rollback.withhold ? undefined : { values },
    });
  }

  /**
   * A checkpoint. `witness` names records of other ledgers this actor has
   * seen: from then on, those ledgers cannot lose them unnoticed.
   */
  async checkpoint(signer: Signer, witness: Source[] = []): Promise<SignedRecord<"HEAD">> {
    return this.append(signer, { kind: "HEAD", body: {}, refs: this.refsFor(witness), content: this.carry(witness) });
  }

  /** Close the ledger. Nothing can be appended after this. */
  async close(signer: Signer): Promise<SignedRecord<"HEAD">> {
    return this.append(signer, { kind: "HEAD", body: { final: true } });
  }
}

/** A record without its content: what travels as a `cited` copy. */
function bare<K extends Kind>(record: SignedRecord<K>): SignedRecord<K> {
  return { entry: record.entry, hash: record.hash, sig: record.sig };
}
