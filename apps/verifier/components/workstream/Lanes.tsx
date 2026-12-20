"use client";

import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { Cell, Edge, Lane, Review, View } from "@/lib/workstream";
import { EDGE, KIND_COLOR, TONE_COLOR, VERDICT } from "./tone";

// Edges and review rails are drawn from row and lane numbers alone. Only the
// width of a lane and of the gap between lanes depend on the room there is:
// the gaps give way first, then the lanes, down to a width a record can still
// be read at. Past that the frame scrolls sideways, and says so.
const LANE_W = 244;
const LANE_MIN = 192;
const GAP = 84;
const GAP_MIN = 48;
const RAIL = 16;
const HEAD_H = 78;
const ROW_H = 72;
const CARD_H = 60;
const PAD = 16;

type Geometry = { laneW: number; gap: number; cardW: number; width: number };

function geometry(lanes: number, room: number | undefined): Geometry {
  const n = Math.max(1, lanes);
  const span = (laneW: number, gap: number) => PAD * 2 + n * laneW + (n - 1) * gap;
  let laneW = LANE_W;
  let gap = GAP;
  if (room !== undefined && span(laneW, gap) > room) {
    if (n > 1) gap = Math.max(GAP_MIN, Math.floor((room - PAD * 2 - n * laneW) / (n - 1)));
    if (span(laneW, gap) > room) laneW = Math.max(LANE_MIN, Math.floor((room - PAD * 2 - (n - 1) * gap) / n));
  }
  return { laneW, gap, cardW: laneW - RAIL - 4, width: span(laneW, gap) };
}

const laneX = (g: Geometry, lane: number) => PAD + lane * (g.laneW + g.gap);
const cardX = (g: Geometry, lane: number) => laneX(g, lane) + RAIL + 4;
const cardY = (row: number) => HEAD_H + row * ROW_H + (ROW_H - CARD_H) / 2;

export function Lanes({ view, selected, onSelect }: { view: View; selected: string | null; onSelect: (id: string) => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<number>();
  const [ends, setEnds] = useState({ start: true, end: true });
  const g = geometry(view.lanes.length, room);
  const height = HEAD_H + view.rows * ROW_H + PAD;

  const look = useCallback(() => {
    const el = frame.current;
    if (el === null) return;
    setEnds({
      start: el.scrollLeft <= 1,
      end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1,
    });
  }, []);

  useEffect(() => {
    const el = frame.current;
    if (el === null) return;
    const measure = () => {
      setRoom(el.clientWidth);
      look();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [look]);

  useEffect(look, [look, g.width]);

  const wider = room !== undefined && g.width > room;
  return (
    <div>
      <div className="relative">
        <div
          ref={frame}
          onScroll={look}
          className="overflow-x-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]/40 scroll-mono"
        >
          <div
            className="relative mx-auto"
            style={{ width: g.width, height }}
            role="list"
            aria-label="Records of each ledger, in the order their times claim"
          >
            {view.lanes.map((lane) => (
              <LaneColumn key={lane.index} g={g} lane={lane} height={height} />
            ))}
            <Rails g={g} reviews={view.reviews} byId={view.byId} onSelect={onSelect} />
            <Edges g={g} edges={view.edges} byId={view.byId} width={g.width} height={height} />
            {view.cells.map((cell) => (
              <CellCard key={cell.id} g={g} cell={cell} selected={selected === cell.id} onSelect={onSelect} />
            ))}
          </div>
        </div>
        {wider && (
          <>
            <Fade side="left" shown={!ends.start} />
            <Fade side="right" shown={!ends.end} />
          </>
        )}
      </div>
      {wider && (
        <p className="mt-2 text-[11px] text-[var(--color-warn)]">
          {view.lanes.length} ledgers are wider than this window: scroll the lanes sideways to see them all.
        </p>
      )}
    </div>
  );
}

/** A shade over the edge of the lanes, while there is more to scroll to on that side. */
function Fade({ side, shown }: { side: "left" | "right"; shown: boolean }) {
  return (
    <div
      aria-hidden
      className={`pointer-events-none absolute inset-y-px w-14 transition-opacity duration-200 ${side === "left" ? "left-px rounded-l-xl" : "right-px rounded-r-xl"} ${shown ? "opacity-100" : "opacity-0"}`}
      style={{
        background: `linear-gradient(to ${side === "left" ? "right" : "left"}, var(--color-bg) 15%, transparent)`,
      }}
    />
  );
}

function LaneColumn({ g, lane, height }: { g: Geometry; lane: Lane; height: number }) {
  const tone = lane.result ? VERDICT[lane.result] : undefined;
  const findings = lane.failures.length + lane.unchecked.length;
  return (
    <>
      <div
        aria-hidden
        className={`absolute rounded-lg ${lane.supplied ? "bg-white/[0.018]" : "border border-dashed border-[var(--color-border-strong)]"}`}
        style={{
          left: laneX(g, lane.index),
          top: HEAD_H - 8,
          width: g.laneW,
          height: height - HEAD_H - PAD + 16,
        }}
      />
      <div className="absolute px-1" style={{ left: laneX(g, lane.index), top: 12, width: g.laneW }}>
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-sm font-semibold truncate" title={lane.ledger}>
            {lane.ledger}
          </span>
          {tone ? (
            <span
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider font-mono"
              style={{ color: tone.color, background: tone.soft }}
            >
              {tone.label}
            </span>
          ) : (
            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider font-mono text-[var(--color-warn)] bg-[rgba(250,204,21,0.10)]">
              not supplied
            </span>
          )}
        </div>
        <p className="mt-1 text-[11px] text-[var(--color-text-faint)] truncate">
          {lane.supplied
            ? [
                lane.keeper ? `kept by ${lane.keeper}` : undefined,
                `${lane.records} record${lane.records === 1 ? "" : "s"}`,
                lane.closed ? "closed" : undefined,
              ]
                .filter(Boolean)
                .join(" · ")
            : "shown from copies the others carry"}
        </p>
        {findings > 0 && (
          <p
            className="mt-0.5 text-[11px] truncate"
            style={{
              color: lane.failures.length > 0 ? "var(--color-danger)" : "var(--color-warn)",
            }}
          >
            {[...lane.failures, ...lane.unchecked].map((finding) => finding.check).join(", ")} · about the whole ledger
          </p>
        )}
      </div>
    </>
  );
}

const CellCard = memo(function CellCard({
  g,
  cell,
  selected,
  onSelect,
}: {
  g: Geometry;
  cell: Cell;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const failed = cell.failures.length;
  const unchecked = cell.unchecked.length;
  const ghost = cell.copy !== undefined;
  const missing = cell.kind === "MISSING";
  const border =
    failed > 0 ? "var(--color-danger)" : unchecked > 0 ? "rgba(250,204,21,0.55)" : selected ? "var(--color-accent)" : undefined;
  const facts = cell.facts.filter((fact) => fact.tone !== "info" || cell.facts.length <= 2).slice(0, 2);
  return (
    <button
      type="button"
      id={`cell-${cell.id}`}
      role="listitem"
      onClick={() => onSelect(cell.id)}
      aria-label={`${cell.ledger} record ${cell.sequence}: ${cell.kind}, ${cell.summary}${failed ? `, ${failed} failed check${failed === 1 ? "" : "s"}` : ""}${unchecked ? `, ${unchecked} not checked` : ""}`}
      className={`absolute rounded-md border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-accent)] ${
        missing ? "border-dashed bg-transparent" : ghost ? "border-dashed bg-[var(--color-surface)]/70" : "bg-[var(--color-surface)]"
      } ${selected ? "ring-2 ring-[var(--color-accent)]/60" : "hover:border-[var(--color-border-strong)]"}`}
      style={{
        left: cardX(g, cell.lane),
        top: cardY(cell.row),
        width: g.cardW,
        height: CARD_H,
        borderColor: border,
      }}
    >
      <div className="flex items-center gap-1.5 text-[10px] font-mono leading-none min-w-0">
        <span className="text-[var(--color-text-faint)] tabular-nums">#{cell.sequence}</span>
        <span className="font-semibold tracking-wide" style={{ color: KIND_COLOR[cell.kind] ?? "var(--color-text)" }}>
          {cell.kind}
        </span>
        <span className="truncate text-[var(--color-text-muted)]">{cell.signer ?? ""}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {failed > 0 && (
            <span className="rounded bg-[var(--color-danger-soft)] px-1 py-0.5 text-[var(--color-danger)]">{failed} failed</span>
          )}
          {unchecked > 0 && (
            <span className="rounded bg-[rgba(250,204,21,0.10)] px-1 py-0.5 text-[var(--color-warn)]">{unchecked} unchecked</span>
          )}
        </span>
      </div>
      <div className="mt-1.5 truncate text-[12px] leading-tight text-[var(--color-text)]">{cell.summary}</div>
      <div className="mt-1 flex gap-1.5 text-[10px] leading-none min-w-0 overflow-hidden whitespace-nowrap">
        {ghost ? (
          <span className="text-[var(--color-text-faint)] truncate">copy carried by {cell.copy?.carriedBy}</span>
        ) : (
          facts.map((fact) => (
            <span key={fact.text} className="truncate" style={{ color: TONE_COLOR[fact.tone] }}>
              {fact.text}
            </span>
          ))
        )}
      </div>
    </button>
  );
});

function Edges({ g, edges, byId, width, height }: { g: Geometry; edges: Edge[]; byId: Map<string, Cell>; width: number; height: number }) {
  return (
    <svg className="absolute inset-0 pointer-events-none" width={width} height={height} aria-hidden>
      <defs>
        {Object.entries(EDGE).map(([kind, style]) => (
          <marker
            key={kind}
            id={`arrow-${kind}`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L8,4 L0,8 z" fill={style.color} />
          </marker>
        ))}
      </defs>
      {edges.map((edge) => {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);
        if (from === undefined || to === undefined) return null;
        const style = EDGE[edge.kind];
        return (
          <path
            key={`${edge.kind}:${edge.from}:${edge.to}`}
            d={path(g, from, to, edge.kind === "asks" || edge.kind === "grants" ? 12 : 22)}
            fill="none"
            stroke={style.color}
            strokeOpacity={0.85}
            strokeWidth={1.5}
            strokeDasharray={style.dash}
            markerEnd={`url(#arrow-${edge.kind})`}
          />
        );
      })}
    </svg>
  );
}

/** A curve from one card to another: across the gap between lanes, or out and back on the right of a lane. */
function path(g: Geometry, from: Cell, to: Cell, bulge: number): string {
  const y1 = cardY(from.row) + CARD_H / 2;
  const y2 = cardY(to.row) + CARD_H / 2;
  if (from.lane === to.lane) {
    const x = cardX(g, from.lane) + g.cardW;
    return `M${x},${y1} C${x + bulge},${y1} ${x + bulge},${y2} ${x + 2},${y2}`;
  }
  const rightward = from.lane < to.lane;
  const x1 = rightward ? cardX(g, from.lane) + g.cardW : cardX(g, from.lane);
  const x2 = rightward ? cardX(g, to.lane) - 2 : cardX(g, to.lane) + g.cardW + 2;
  const mid = (x2 - x1) / 2;
  return `M${x1},${y1} C${x1 + mid},${y1} ${x2 - mid},${y2} ${x2},${y2}`;
}

/** The range each review covers, as a bar on the left edge of its lane. Overlapping ranges take separate tracks. */
function Rails({
  g,
  reviews,
  byId,
  onSelect,
}: {
  g: Geometry;
  reviews: Review[];
  byId: Map<string, Cell>;
  onSelect: (id: string) => void;
}) {
  const tracks = new Map<Review, number>();
  const ends = new Map<number, number[]>(); // lane → the last row of each track
  for (const review of [...reviews].sort((a, b) => a.fromRow - b.fromRow)) {
    const lane = ends.get(review.lane) ?? [];
    let track = lane.findIndex((last) => last < review.fromRow);
    if (track === -1) track = lane.length;
    lane[track] = review.toRow;
    ends.set(review.lane, lane);
    tracks.set(review, Math.min(track, 2));
  }
  return (
    <>
      {reviews.map((review) => {
        const track = tracks.get(review) ?? 0;
        const top = cardY(review.fromRow);
        const bottom = cardY(review.toRow) + CARD_H;
        const reviewCell = byId.get(review.cell);
        // A review counts as looking after the fact only when its own record holds up (spec §9.4): one whose
        // record failed a check is drawn as broken, one whose checks could not all run as unconfirmed.
        const failed = (reviewCell?.failures.length ?? 0) > 0;
        const unconfirmed = (reviewCell?.unchecked.length ?? 0) > 0;
        const color =
          review.verdict === "disputed" || failed ? "var(--color-danger)" : unconfirmed ? "var(--color-warn)" : "var(--color-success)";
        const standing = failed ? "; its record failed a check" : unconfirmed ? "; not every check of its record could run" : "";
        return (
          <button
            key={review.cell}
            type="button"
            onClick={() => onSelect(review.cell)}
            title={`Reviewed by ${review.reviewer}: #${review.from}–#${review.to}, ${review.verdict}${reviewCell ? ` (record #${reviewCell.sequence})` : ""}${standing}`}
            aria-label={`Review by ${review.reviewer} of records ${review.from} to ${review.to}, ${review.verdict}`}
            className="absolute rounded-full opacity-80 hover:opacity-100"
            style={{
              left: laneX(g, review.lane) + 3 + track * 5,
              top,
              width: 3,
              height: bottom - top,
              background: color,
            }}
          />
        );
      })}
    </>
  );
}

export function Legend({ edges }: { edges: Edge[] }) {
  const contradicted = edges.some((edge) => edge.kind === "contradicts");
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[11px] text-[var(--color-text-faint)]">
      {(["task", "result", "declined", "grants"] as const).map((kind) => (
        <span key={kind} className="inline-flex items-center gap-1.5">
          <svg width="26" height="8" aria-hidden>
            <line x1="1" y1="4" x2="25" y2="4" stroke={EDGE[kind].color} strokeWidth="1.5" strokeDasharray={EDGE[kind].dash} />
          </svg>
          {kind === "grants" ? "held, approved, run" : EDGE[kind].label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-3 w-[3px] rounded-full bg-[var(--color-success)]" />
        what a review covers
      </span>
      {contradicted && (
        <span className="inline-flex items-center gap-1.5 text-[var(--color-danger)]">
          <svg width="26" height="8" aria-hidden>
            <line x1="1" y1="4" x2="25" y2="4" stroke={EDGE.contradicts.color} strokeWidth="1.5" strokeDasharray={EDGE.contradicts.dash} />
          </svg>
          {EDGE.contradicts.label}
        </span>
      )}
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-3 w-4 rounded-sm border border-dashed border-[var(--color-border-strong)]" />a copy another ledger
        carries
      </span>
    </div>
  );
}
