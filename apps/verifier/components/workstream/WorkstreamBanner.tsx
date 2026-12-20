"use client";

import type { WorkstreamResponse } from "@/app/workstream/actions";
import type { View } from "@/lib/workstream";
import { AlertTriangle, Check, RotateCcw } from "../icons";
import { VERDICT } from "./tone";

export function WorkstreamBanner({
  response,
  view,
  source,
  onReset,
  pending,
}: {
  response: WorkstreamResponse;
  view: View | null;
  source?: string;
  onReset: () => void;
  pending: boolean;
}) {
  const reset = (
    <button
      type="button"
      onClick={onReset}
      className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-1.5 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
    >
      <RotateCcw className="size-3.5" />
      Start over
    </button>
  );

  if (!response.ok) {
    return (
      <div className="rounded-xl border border-[var(--color-danger)]/40 bg-[var(--color-danger-soft)] px-5 py-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-2 min-w-0">
            <div className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--color-danger)]">
              <AlertTriangle className="size-4" />
              No result
            </div>
            <p className="text-sm text-[var(--color-text)]">{response.error}</p>
            {response.problems && (
              <ul className="space-y-1 text-sm text-[var(--color-text-muted)]">
                {response.problems.map((problem) => (
                  <li key={problem.name}>
                    <span className="font-mono text-[var(--color-text)]">{problem.name}</span>: {problem.problem}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {reset}
        </div>
      </div>
    );
  }

  const { result } = response;
  const tone = VERDICT[result.result];
  const failures = result.failures.length;
  const unchecked = result.unchecked.length;
  const brokenLedgers = [...new Set(result.failures.map((finding) => finding.ledger))];

  const headline =
    result.result === "verified"
      ? "Every check ran, and every check passed."
      : result.result === "broken"
        ? `${failures} failed check${failures === 1 ? "" : "s"}, in ${brokenLedgers.join(", ")}.`
        : `Nothing failed, and ${unchecked} check${unchecked === 1 ? "" : "s"} could not run.`;

  const reasons: string[] = [];
  if (!response.keysGiven) reasons.push("No key set was given, so no signature could be checked.");
  else if (result.signers.some((one) => !one.trusted)) {
    const strangers = [...new Set(result.signers.filter((one) => !one.trusted).map((one) => one.id))];
    reasons.push(
      `The key set does not vouch for ${strangers.join(", ")}: what ${strangers.length === 1 ? "that signer" : "they"} signed counts for nothing until someone does.`,
    );
  }
  if (result.notSupplied.length > 0) {
    reasons.push(`Cited and not supplied: ${result.notSupplied.join(", ")}. Copies the other ledgers carry stand in where they can.`);
  }
  if (result.result === "broken") reasons.unshift("A finding names the ledger where the break shows, not who caused it.");

  const stats: Array<{ label: string; value: string; tone?: string }> = view
    ? [
        { label: "ledgers", value: `${view.stats.ledgers}${view.stats.notSupplied ? ` + ${view.stats.notSupplied} cited` : ""}` },
        { label: "records", value: String(view.stats.records) },
        {
          label: "signers vouched for",
          value: `${view.stats.trusted} of ${view.stats.signers}`,
          tone: view.stats.trusted < view.stats.signers ? "var(--color-warn)" : undefined,
        },
        { label: "handoffs closed", value: `${view.stats.closedHandoffs} of ${view.stats.handoffs}` },
        {
          label: "reviewed",
          value: `${view.stats.reviewed} of ${view.stats.ran}`,
          tone: view.stats.reviewed < view.stats.ran ? "var(--color-warn)" : undefined,
        },
        { label: "can be undone", value: String(view.stats.undoable) },
        { label: "awaiting approval", value: String(view.stats.waiting), tone: view.stats.waiting > 0 ? "var(--color-warn)" : undefined },
      ]
    : [];

  return (
    <div
      className="relative rounded-xl border px-5 py-5 sm:px-6 overflow-hidden"
      style={{ borderColor: tone.color, background: `linear-gradient(180deg, ${tone.soft}, transparent 70%), var(--color-surface)` }}
    >
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center gap-2 text-xs uppercase tracking-[0.18em] font-mono" style={{ color: tone.color }}>
            {result.result === "verified" ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}
            {tone.label} · workstream
          </div>
          <p className="text-2xl sm:text-3xl font-semibold tracking-[-0.02em] text-balance">{headline}</p>
          {reasons.map((reason) => (
            <p key={reason} className="text-sm text-[var(--color-text-muted)]">
              {reason}
            </p>
          ))}
          {source && <p className="text-xs text-[var(--color-text-faint)] font-mono">source: {source}</p>}
        </div>
        {reset}
      </div>
      <dl className="mt-5 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-xs font-mono">
        {stats.map((stat) => (
          <div key={stat.label} className="space-y-0.5">
            <dt className="text-[var(--color-text-faint)] uppercase tracking-wider text-[10px]">{stat.label}</dt>
            <dd className="text-base text-[var(--color-text)]" style={{ color: stat.tone }}>
              {stat.value}
            </dd>
          </div>
        ))}
      </dl>
      {pending && <p className="mt-3 text-xs text-[var(--color-text-faint)]">verifying…</p>}
    </div>
  );
}
