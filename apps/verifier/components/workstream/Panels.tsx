"use client";

import type { Finding, WorkstreamResult } from "@model-action-protocol/core/v2";
import type { FileRead } from "@/app/workstream/actions";
import type { UndoState, View } from "@/lib/workstream";
import { short } from "@/lib/workstream";
import { TONE_COLOR } from "./tone";

type Select = (id: string) => void;

export function Panels({ view, result, files, onSelect }: { view: View; result: WorkstreamResult; files: FileRead[]; onSelect: Select }) {
  const place = (ledger: string, sequence?: number) => {
    if (sequence === undefined) return <span className="font-mono text-[12px] text-[var(--color-text-muted)]">{ledger}</span>;
    const lane = view.lanes.find((one) => one.ledger === ledger);
    const cell = lane ? view.byId.get(`${lane.index}:${sequence}`) : undefined;
    return cell ? (
      <button type="button" onClick={() => onSelect(cell.id)} className="font-mono text-[12px] text-[var(--color-accent)] hover:underline">
        {ledger} #{sequence}
      </button>
    ) : (
      <span className="font-mono text-[12px] text-[var(--color-text-muted)]">
        {ledger} #{sequence}
      </span>
    );
  };
  const goto = (id: string | undefined, text: string) =>
    id ? (
      <button type="button" onClick={() => onSelect(id)} className="font-mono text-[12px] text-[var(--color-accent)] hover:underline">
        {text}
      </button>
    ) : (
      <span className="font-mono text-[12px] text-[var(--color-text-muted)]">{text}</span>
    );
  const label = (id: string | undefined) => {
    const cell = id ? view.byId.get(id) : undefined;
    return cell ? `${cell.ledger} #${cell.sequence}` : "?";
  };

  const findings = result.failures.length + result.unchecked.length;
  const groups: Array<[UndoState, string]> = [
    ["can be undone", "Can be undone"],
    ["reversal failed", "A reversal failed"],
    ["reversed", "Already reversed"],
    ["a person decides", "Escalate: a person decides how"],
    ["no reversal recorded", "No reversal recorded"],
  ];

  return (
    <div className="space-y-4">
      {result.result === "broken" && (
        <p className="rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-danger-soft)] px-4 py-2.5 text-xs text-[var(--color-text-muted)]">
          The workstream is broken. What follows is read from the records as supplied, and some of them failed a check: treat it as what
          they claim, not what happened.
        </p>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        {findings > 0 && (
          <Panel title="Findings" note="A finding names the ledger where the break shows, not who caused it (spec §14.8)." wide>
            <FindingList title="Failed" tone="bad" findings={result.failures} place={place} />
            <FindingList title="Not checked" tone="warn" findings={result.unchecked} place={place} />
          </Panel>
        )}

        <Panel title="Handoffs" note="Where each task went, and how far it got (spec §9.1).">
          {view.handoffs.length === 0 ? (
            <Empty>No handoffs.</Empty>
          ) : (
            <ul className="space-y-1.5">
              {view.handoffs.map((row) => (
                <li key={`${row.ledger}:${row.sequence}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">
                  <span className="text-[var(--color-text)]">{row.from}</span>
                  <span className="text-[var(--color-text-faint)]">→</span>
                  <span className="text-[var(--color-text)]">{row.to}</span>
                  <State state={row.state} />
                  {row.root && <span className="text-[11px] text-[var(--color-text-faint)]">root</span>}
                  <span className="ml-auto">{goto(row.cell, `${row.ledger} #${row.sequence}`)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel
          title="What can still be undone"
          note="Executed actions with a RESTORE or COMPENSATE reversal that no rollback lists (spec §10)."
        >
          {view.undo.length === 0 ? (
            <Empty>No action ran.</Empty>
          ) : (
            <div className="space-y-3">
              {groups.map(([state, title]) => {
                const rows = view.undo.filter((row) => row.state === state);
                if (rows.length === 0) return null;
                return (
                  <div key={state}>
                    <p className="text-[11px] uppercase tracking-wider text-[var(--color-text-faint)] font-mono">
                      {title} · {rows.length}
                    </p>
                    <ul className="mt-1 space-y-1">
                      {rows.map((row) => (
                        <li key={row.cell} className="flex items-center gap-2 text-[13px]">
                          <span className="font-mono">{row.tool}</span>
                          {row.strategy && <span className="text-[11px] text-[var(--color-text-faint)]">{row.strategy}</span>}
                          {row.by && <span className="text-[11px] text-[var(--color-text-faint)]">by {label(row.by)}</span>}
                          <span className="ml-auto">{goto(row.cell, `${row.ledger} #${row.sequence}`)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          )}
        </Panel>

        <Panel
          title="Review coverage"
          note="A review is a person looking after the fact. An action no review covers is not a failure; it is a fact to have (spec §9.4)."
        >
          <p className="text-[13px]">
            <span className="text-[var(--color-text)] font-semibold">
              {view.stats.reviewed} of {view.stats.ran}
            </span>{" "}
            <span className="text-[var(--color-text-muted)]">
              actions that ran are covered by a review whose key the key set vouches for.
            </span>
          </p>
          {view.reviews.length > 0 && (
            <ul className="mt-2 space-y-1">
              {view.reviews.map((review) => (
                <li key={review.cell} className="flex items-center gap-2 text-[13px]">
                  <span>{review.reviewer}</span>
                  <span className="text-[var(--color-text-faint)]">
                    #{review.from}–#{review.to}
                  </span>
                  <span style={{ color: review.verdict === "disputed" ? "var(--color-danger)" : "var(--color-success)" }}>
                    {review.verdict}
                  </span>
                  <span className="ml-auto">{goto(review.cell, label(review.cell))}</span>
                </li>
              ))}
            </ul>
          )}
          {result.unreviewed.length > 0 && (
            <div className="mt-3">
              <p className="text-[11px] uppercase tracking-wider text-[var(--color-warn)] font-mono">
                No review covers · {result.unreviewed.length}
              </p>
              <ul className="mt-1 space-y-1">
                {result.unreviewed.map((row) => (
                  <li key={`${row.ledger}:${row.sequence}`} className="flex items-center gap-2 text-[13px]">
                    <span className="font-mono">{row.tool}</span>
                    <span className="ml-auto">{place(row.ledger, row.sequence)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>

        <Panel title="Approvals" note="A person's decision before the fact, spent once (spec §9.4).">
          {view.approvals.length === 0 && view.waiting.length === 0 ? (
            <Empty>No action needed approval.</Empty>
          ) : (
            <ul className="space-y-1.5">
              {view.approvals.map((row) => (
                <li key={row.cell} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px]">
                  <span style={{ color: row.decision === "approved" ? "var(--color-success)" : "var(--color-danger)" }}>
                    {row.decision}
                  </span>
                  <span>by {row.by}</span>
                  <span className="text-[var(--color-text-faint)]">for {label(row.subject)}</span>
                  {row.spentBy ? (
                    <span className="text-[var(--color-text-faint)]">· spent by {label(row.spentBy)}</span>
                  ) : (
                    <span className="text-[var(--color-text-faint)]">· not spent</span>
                  )}
                  <span className="ml-auto">{goto(row.cell, label(row.cell))}</span>
                </li>
              ))}
              {view.waiting.map((id) => (
                <li key={id} className="flex items-center gap-2 text-[13px]">
                  <span className="text-[var(--color-warn)]">waiting for approval</span>
                  <span className="font-mono">{view.byId.get(id)?.summary}</span>
                  <span className="ml-auto">{goto(id, label(id))}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {result.untasked.length > 0 && (
          <Panel
            title="Ran under no task"
            note="No handoff stands behind these, and no scope applies: they ran on the signer's own authority (spec §9.3)."
          >
            <ul className="space-y-1">
              {result.untasked.map((row) => (
                <li key={`${row.ledger}:${row.sequence}`} className="flex items-center gap-2 text-[13px]">
                  <span className="font-mono">{row.tool}</span>
                  <span className="text-[var(--color-text-faint)]">by {row.signer}</span>
                  <span className="ml-auto">{place(row.ledger, row.sequence)}</span>
                </li>
              ))}
            </ul>
          </Panel>
        )}

        <Panel title="Signers" note="Who signed, and whether the key set given vouches for the key.">
          <ul className="space-y-1">
            {result.signers.map((one) => (
              <li key={`${one.kid}:${one.id}`} className="flex items-center gap-2 text-[13px]">
                <span>{one.id}</span>
                <span className="text-[11px] text-[var(--color-text-faint)]">{one.type}</span>
                <span className="font-mono text-[11px] text-[var(--color-text-faint)]" title={one.kid}>
                  {short(one.kid)}
                </span>
                <span className="ml-auto text-[12px]" style={{ color: one.trusted ? "var(--color-success)" : "var(--color-warn)" }}>
                  {one.trusted ? "in the key set" : "not in the key set"}
                </span>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title="Files read" note="Each file read under the rules of spec §12.1.">
          <ul className="space-y-1">
            {files.map((file) => (
              <li key={file.name} className="flex items-center gap-2 text-[13px]">
                <span className="font-mono text-[12px] truncate">{file.name}</span>
                <span className="ml-auto shrink-0 text-[12px] text-[var(--color-text-muted)]">
                  {file.role === "keys"
                    ? `key set · ${file.keys} key${file.keys === 1 ? "" : "s"}`
                    : `ledger ${file.ledger ?? "(no id)"} · ${file.records ?? "?"} records`}
                </span>
              </li>
            ))}
          </ul>
          {result.notSupplied.length > 0 && (
            <div className="mt-3">
              <p className="text-[11px] uppercase tracking-wider text-[var(--color-warn)] font-mono">
                Cited, and in no file · {result.notSupplied.length}
              </p>
              <ul className="mt-1 space-y-1">
                {result.notSupplied.map((ledger) => (
                  <li key={`missing:${ledger}`} className="flex items-center gap-2 text-[13px]">
                    <span className="font-mono text-[12px]">{ledger}</span>
                    <span className="ml-auto text-[12px] text-[var(--color-text-muted)]">ledger · add its file to check it</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

function Panel({ title, note, wide, children }: { title: string; note?: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <section
      className={`min-w-0 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4 ${wide ? "md:col-span-2" : ""}`}
    >
      <h3 className="text-[11px] uppercase tracking-[0.16em] font-mono text-[var(--color-text-muted)]">{title}</h3>
      {note && <p className="mt-1 text-xs text-[var(--color-text-faint)]">{note}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] text-[var(--color-text-faint)]">{children}</p>;
}

function State({ state }: { state: string }) {
  const color = state === "closed" ? "var(--color-success)" : state === "declined" ? "var(--color-text-faint)" : "var(--color-warn)";
  return (
    <span
      className="rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider font-mono"
      style={{ color, background: "rgba(255,255,255,0.04)" }}
    >
      {state}
    </span>
  );
}

function FindingList({
  title,
  tone,
  findings,
  place,
}: {
  title: string;
  tone: "bad" | "warn";
  findings: Finding[];
  place: (ledger: string, sequence?: number) => React.ReactNode;
}) {
  if (findings.length === 0) return null;
  return (
    <div className="mb-3 last:mb-0">
      <p className="text-[11px] uppercase tracking-wider font-mono" style={{ color: TONE_COLOR[tone] }}>
        {title} · {findings.length}
      </p>
      <ul className="mt-1.5 space-y-1.5">
        {findings.map((finding) => (
          <li
            key={`${finding.ledger}:${finding.sequence ?? "-"}:${finding.check}`}
            className="grid grid-cols-[auto_minmax(0,1fr)] sm:grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-x-3 text-[13px]"
          >
            <span>{place(finding.ledger, finding.sequence)}</span>
            <span className="font-mono text-[11px]" style={{ color: TONE_COLOR[tone] }}>
              {finding.check}
            </span>
            <span className="col-span-2 sm:col-span-1 text-[var(--color-text-muted)] [overflow-wrap:anywhere]">{finding.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
