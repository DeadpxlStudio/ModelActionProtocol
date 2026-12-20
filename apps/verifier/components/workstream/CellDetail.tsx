"use client";

import { useEffect } from "react";
import type { WorkstreamResult } from "@model-action-protocol/core/v2";
import type { Cell, View } from "@/lib/workstream";
import { short } from "@/lib/workstream";
import { KIND_COLOR, TONE_COLOR } from "./tone";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const DIGEST = /^[0-9a-f]{64}$/;

export function CellDetail({
  cell,
  view,
  signers,
  onClose,
  onSelect,
}: {
  cell: Cell;
  view: View;
  signers: WorkstreamResult["signers"];
  onClose: () => void;
  onSelect: (id: string) => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const entry = cell.entry;
  const actor = isObj(entry?.actor) ? entry.actor : undefined;
  const intent = isObj(entry?.intent) ? entry.intent : undefined;
  const body = isObj(entry?.body) ? entry.body : undefined;
  const signer = signers.find((one) => one.kid === actor?.kid && one.id === actor?.id);

  const link = (hash: unknown) => {
    if (typeof hash !== "string") return <span className="text-[var(--color-text-faint)]">—</span>;
    const target = view.byHash.get(hash);
    const found = target ? view.byId.get(target) : undefined;
    if (found === undefined) {
      return (
        <span className="font-mono" title={hash}>
          {short(hash)} <span className="text-[var(--color-text-faint)]">(not in what was supplied)</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={() => onSelect(found.id)}
        className="font-mono text-[var(--color-accent)] hover:underline"
        title={hash}
      >
        {found.ledger} #{found.sequence} {found.kind}
      </button>
    );
  };

  return (
    <aside
      aria-label={`Record ${cell.sequence} of ${cell.ledger}`}
      className="fixed z-30 inset-x-0 bottom-0 max-h-[70dvh] overflow-y-auto rounded-t-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] shadow-2xl shadow-black/60 lg:inset-auto lg:right-4 lg:top-20 lg:bottom-4 lg:max-h-none lg:w-[420px] lg:rounded-xl scroll-mono"
    >
      <header className="sticky top-0 flex items-center justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3">
        <div className="min-w-0">
          <p className="font-mono text-xs text-[var(--color-text-faint)] truncate">
            {cell.ledger} · #{cell.sequence}
            {cell.copy ? " · copy" : ""}
          </p>
          <p className="font-mono text-sm font-semibold" style={{ color: KIND_COLOR[cell.kind] }}>
            {cell.kind} <span className="font-normal text-[var(--color-text)]">{cell.summary}</span>
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md border border-[var(--color-border)] px-2 py-1 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
        >
          Close
        </button>
      </header>

      <div className="space-y-5 px-4 py-4 text-[13px]">
        {cell.kind === "MISSING" && (
          <p className="text-[var(--color-text-muted)]">
            The ledger holds no record here, and something says it should: a copy another ledger carries, or a record that cites this place.
            The findings below say what.
          </p>
        )}

        {(cell.failures.length > 0 || cell.unchecked.length > 0) && (
          <section className="space-y-2">
            {cell.failures.map((finding) => (
              <Finding key={`f-${finding.check}`} tone="bad" check={finding.check} message={finding.message} />
            ))}
            {cell.unchecked.map((finding) => (
              <Finding key={`u-${finding.check}`} tone="warn" check={finding.check} message={finding.message} />
            ))}
          </section>
        )}

        {cell.facts.length > 0 && (
          <section className="space-y-1">
            {cell.facts.map((fact) => (
              <p key={fact.text} style={{ color: TONE_COLOR[fact.tone] }}>
                {fact.cell ? (
                  <button type="button" onClick={() => onSelect(fact.cell as string)} className="hover:underline text-left">
                    {fact.text} →
                  </button>
                ) : (
                  fact.text
                )}
              </p>
            ))}
          </section>
        )}

        {entry && (
          <dl className="grid grid-cols-[7.5rem_1fr] gap-x-3 gap-y-1.5">
            <Row label="signed by">
              {String(actor?.id ?? "?")} <span className="text-[var(--color-text-faint)]">({String(actor?.type ?? "?")})</span>
              {actor?.onBehalfOf !== undefined && <span className="text-[var(--color-text-faint)]"> for {String(actor.onBehalfOf)}</span>}
            </Row>
            <Row label="key">
              <span className="font-mono" title={String(actor?.kid ?? "")}>
                {typeof actor?.kid === "string" ? short(actor.kid) : "—"}
              </span>{" "}
              {signer ? (
                signer.trusted ? (
                  <span className="text-[var(--color-success)]">in the key set</span>
                ) : (
                  <span className="text-[var(--color-warn)]">not in the key set</span>
                )
              ) : null}
            </Row>
            <Row label="time claimed">
              <span className="font-mono">{String(entry.timestamp ?? "—")}</span>
            </Row>
            {Array.isArray(entry.lineage) && (
              <Row label="lineage">
                <span className="font-mono text-[12px]">{entry.lineage.map(String).join(" → ")}</span>
              </Row>
            )}
            {intent?.goal !== undefined && <Row label="goal">{String(intent.goal)}</Row>}
            {intent?.taskRef !== undefined && <Row label="under the task">{link(intent.taskRef)}</Row>}
            {intent?.grantRef !== undefined && <Row label="on approval">{link(intent.grantRef)}</Row>}
            {body &&
              Object.entries(body).map(([key, value]) => (
                <Row key={key} label={key}>
                  {typeof value === "string" &&
                  DIGEST.test(value) &&
                  ["subject", "accepts", "handoff", "toHash", "target", "corrects"].includes(key) ? (
                    link(value)
                  ) : (
                    <Value value={value} />
                  )}
                </Row>
              ))}
            {Array.isArray(entry.refs) && entry.refs.length > 0 && (
              <Row label="refs">
                <ul className="space-y-1">
                  {entry.refs.map((ref, i) => (
                    <li key={i}>
                      {isObj(ref) ? (
                        <>
                          <span className="font-mono text-[12px]">{String(ref.ledger)}</span> {link(ref.entryHash)}
                          {ref.head !== undefined && (
                            <span className="text-[var(--color-text-faint)]"> · head {short(String(ref.head))}</span>
                          )}
                        </>
                      ) : (
                        <Value value={ref} />
                      )}
                    </li>
                  ))}
                </ul>
              </Row>
            )}
            <Row label="hash">
              <span className="font-mono break-all text-[11px] text-[var(--color-text-muted)]">{cell.hash ?? "—"}</span>
            </Row>
          </dl>
        )}

        {cell.copy && (
          <p className="text-[var(--color-text-muted)]">
            {view.lanes[cell.lane]?.supplied
              ? "The ledger as supplied does not hold this record. It is known from a signed copy that "
              : "This ledger was not supplied. The record is known from a signed copy that "}
            <button type="button" onClick={() => onSelect(cell.copy!.cell)} className="text-[var(--color-accent)] hover:underline">
              {cell.copy.carriedBy}
            </button>{" "}
            {view.lanes[cell.lane]?.supplied ? "carries." : "carries, so the rules about it still run (spec §9.2)."}
          </p>
        )}

        {cell.record !== undefined && (
          <details className="group">
            <summary className="cursor-pointer text-xs text-[var(--color-text-faint)] hover:text-[var(--color-text-muted)]">
              {cell.copy ? "the copy as carried" : "the record as supplied"}
            </summary>
            <pre className="mt-2 max-h-80 overflow-auto rounded-md bg-[var(--color-bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--color-text-muted)] scroll-mono">
              {JSON.stringify(cell.record, null, 2)}
            </pre>
          </details>
        )}
      </div>
    </aside>
  );
}

function Finding({ tone, check, message }: { tone: "bad" | "warn"; check: string; message: string }) {
  return (
    <div
      className="rounded-md border px-3 py-2"
      style={{
        borderColor: tone === "bad" ? "rgba(239,68,68,0.45)" : "rgba(250,204,21,0.35)",
        background: tone === "bad" ? "var(--color-danger-soft)" : "rgba(250,204,21,0.06)",
      }}
    >
      <p className="font-mono text-[11px] uppercase tracking-wider" style={{ color: TONE_COLOR[tone] }}>
        {tone === "bad" ? "failed" : "not checked"} · {check}
      </p>
      <p className="mt-0.5 text-[var(--color-text)]">{message}</p>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-[var(--color-text-faint)] text-[12px] pt-px">{label}</dt>
      <dd className="min-w-0 break-words text-[var(--color-text)]">{children}</dd>
    </>
  );
}

function Value({ value }: { value: unknown }) {
  if (typeof value === "string") {
    return DIGEST.test(value) ? (
      <span className="font-mono text-[12px]" title={value}>
        {short(value)}
      </span>
    ) : (
      <span>{value}</span>
    );
  }
  // A list of names reads as a list; an addressee as its id, with its key when one is named.
  if (Array.isArray(value) && value.length > 0 && value.every((one) => typeof one === "string" && !DIGEST.test(one))) {
    return <span className="font-mono text-[12px] break-words">{value.join(", ")}</span>;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const one = value as Record<string, unknown>;
    if (typeof one.id === "string" && keys.every((key) => key === "id" || (key === "kid" && typeof one.kid === "string"))) {
      return (
        <span>
          {one.id}
          {typeof one.kid === "string" && (
            <span className="ml-1.5 font-mono text-[11px] text-[var(--color-text-faint)]" title={one.kid}>
              key {short(one.kid)}
            </span>
          )}
        </span>
      );
    }
  }
  return <span className="font-mono text-[12px] break-all">{JSON.stringify(value)}</span>;
}
