import type { Metadata } from "next";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { WorkstreamVerifier } from "@/components/workstream/WorkstreamVerifier";
import { SAMPLE_CASES, sampleFiles } from "@/lib/samples";

export const metadata: Metadata = {
  title: "MAP Verifier — a workstream of several agents (v0.2 draft)",
  description:
    "Verify the ledgers of several agents as one workstream: signatures, handoffs signed on both sides, scope that only narrows, approvals before the fact and reviews after it.",
};

export default async function WorkstreamPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const name = typeof sp.case === "string" ? sp.case : undefined;
  const files = name ? sampleFiles(name) : undefined;
  const initial = name && files ? { name, files } : undefined;

  return (
    <div className="flex flex-col min-h-[100dvh]">
      <Header />
      <WorkstreamVerifier key={initial?.name ?? "empty"} samples={SAMPLE_CASES} initial={initial} />
      <Footer />
    </div>
  );
}
