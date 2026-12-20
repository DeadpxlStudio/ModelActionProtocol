import type { EdgeKind, Tone } from "@/lib/workstream";

export const KIND_COLOR: Record<string, string> = {
  ACTION: "#f5f6f8",
  HANDOFF: "#fb923c",
  ACCEPT: "#93c5fd",
  RETURN: "#4ade80",
  APPROVAL: "#facc15",
  REVIEW: "#a5b4fc",
  ROLLBACK: "#f472b6",
  HEAD: "#9ba0ab",
  MALFORMED: "#ef4444",
  MISSING: "#ef4444",
};

export const TONE_COLOR: Record<Tone, string> = {
  good: "var(--color-success)",
  warn: "var(--color-warn)",
  bad: "var(--color-danger)",
  info: "var(--color-text-muted)",
};

export const VERDICT = {
  verified: { color: "var(--color-success)", soft: "var(--color-success-soft)", label: "Verified" },
  broken: { color: "var(--color-danger)", soft: "var(--color-danger-soft)", label: "Broken" },
  inconclusive: { color: "var(--color-warn)", soft: "rgba(250,204,21,0.10)", label: "Inconclusive" },
} as const;

export const EDGE: Record<EdgeKind, { color: string; dash?: string; label: string }> = {
  task: { color: "#fb923c", label: "a task handed over" },
  result: { color: "#4ade80", label: "a result handed back" },
  declined: { color: "#9ba0ab", dash: "5 4", label: "declined" },
  asks: { color: "#facc15", dash: "2 3", label: "held for approval" },
  grants: { color: "#facc15", dash: "2 3", label: "runs on the approval" },
  contradicts: { color: "#f87171", dash: "4 3", label: "carries a copy this place contradicts" },
};
