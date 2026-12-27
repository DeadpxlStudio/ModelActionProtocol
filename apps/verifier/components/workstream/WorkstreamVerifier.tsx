"use client";

import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { verifyWorkstreamAction, type InFile, type WorkstreamResponse } from "@/app/workstream/actions";
import type { SampleCase } from "@/lib/samples";
import { buildView } from "@/lib/workstream";
import { CellDetail } from "./CellDetail";
import { Lanes, Legend } from "./Lanes";
import { Panels } from "./Panels";
import { WorkstreamBanner } from "./WorkstreamBanner";
import { WorkstreamDrop } from "./WorkstreamDrop";

export interface InitialWorkstream {
  name: string;
  files: InFile[];
}

export function WorkstreamVerifier({ samples, initial }: { samples: SampleCase[]; initial?: InitialWorkstream }) {
  const router = useRouter();
  const [response, setResponse] = useState<WorkstreamResponse | null>(null);
  const [source, setSource] = useState<string | undefined>();
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = useCallback((files: InFile[], label: string) => {
    setSource(label);
    setSelected(null);
    startTransition(async () => {
      setResponse(await verifyWorkstreamAction(files));
    });
  }, []);

  useEffect(() => {
    if (initial) run(initial.files, `the specification's case "${initial.name}"`);
    // intentional: run once on mount; the page gives each case its own instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const view = useMemo(() => (response?.ok ? buildView(response.ledgers, response.result) : null), [response]);

  const select = useCallback((id: string) => {
    setSelected(id);
    document.getElementById(`cell-${id}`)?.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
  }, []);

  const reset = useCallback(() => {
    setResponse(null);
    setSelected(null);
    setSource(undefined);
    if (initial) router.replace("/workstream");
  }, [initial, router]);

  if (response === null) {
    return (
      <main className="py-10 sm:py-16">
        <div className="w-full max-w-5xl mx-auto px-4 sm:px-6">
          {initial ? (
            <p className="text-center text-sm text-[var(--color-text-muted)]">Verifying the case &ldquo;{initial.name}&rdquo;…</p>
          ) : (
            <WorkstreamDrop samples={samples} onSubmit={run} pending={pending} />
          )}
        </div>
      </main>
    );
  }

  const cell = selected && view ? view.byId.get(selected) : undefined;
  return (
    <main className="py-8 sm:py-12">
      <div className="w-full max-w-6xl mx-auto px-4 sm:px-6 space-y-6">
        <WorkstreamBanner response={response} view={view} source={source} onReset={reset} pending={pending} />
        {view && response.ok && (
          <>
            <div className="space-y-3">
              <Legend edges={view.edges} />
              <Lanes view={view} selected={selected} onSelect={select} />
              <p className="text-xs text-[var(--color-text-faint)]">
                One lane for each ledger, each in its own order, set against the others by the time each record claims. Select a record to
                see what it says and what was found.
              </p>
            </div>
            <Panels view={view} result={response.result} files={response.files} onSelect={select} />
          </>
        )}
      </div>
      {cell && view && response.ok && (
        <CellDetail cell={cell} view={view} signers={response.result.signers} onClose={() => setSelected(null)} onSelect={select} />
      )}
    </main>
  );
}
