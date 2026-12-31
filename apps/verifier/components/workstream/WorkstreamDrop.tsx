"use client";

import Link from "next/link";
import { useCallback, useRef, useState, type DragEvent } from "react";
import type { InFile } from "@/app/workstream/actions";
import type { SampleCase } from "@/lib/samples";
import { ArrowRight, FileJson } from "../icons";
import { VERDICT } from "./tone";

/** The bytes of a file, as base64: the server reads them under spec §12.1, which a browser's text decoder would get around. */
async function toInFile(file: File): Promise<InFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { name: file.name, base64: btoa(binary) };
}

export function WorkstreamDrop({
  samples,
  onSubmit,
  pending,
}: {
  samples: SampleCase[];
  onSubmit: (files: InFile[], label: string) => void;
  pending: boolean;
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const pickerRef = useRef<HTMLInputElement>(null);

  const add = useCallback((more: FileList | null) => {
    if (!more) return;
    setFiles((current) => {
      const byName = new Map(current.map((file) => [file.name, file]));
      for (const file of Array.from(more)) byName.set(file.name, file);
      return [...byName.values()];
    });
  }, []);

  const submit = useCallback(async () => {
    if (files.length === 0) return;
    onSubmit(await Promise.all(files.map(toInFile)), files.map((file) => file.name).join(", "));
  }, [files, onSubmit]);

  const onDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(false);
      add(event.dataTransfer.files);
    },
    [add],
  );

  return (
    <div className="space-y-10">
      <div className="space-y-3 text-center">
        <p className="inline-flex items-center gap-2 text-xs uppercase tracking-[0.18em] text-[var(--color-text-faint)] font-mono">
          <span className="size-1.5 rounded-full bg-[var(--color-accent)]" />
          Workstreams · v0.2 draft
        </p>
        <h1 className="text-3xl sm:text-5xl font-semibold tracking-[-0.02em] text-balance">
          Several agents, one piece of work.
          <br />
          <span className="text-[var(--color-text-muted)]">Check what each one did, and under whose authority.</span>
        </h1>
        <p className="text-[var(--color-text-muted)] text-sm sm:text-base max-w-2xl mx-auto">
          Add the ledger of every agent in a workstream, and the key set that says whose keys are whose. Each ledger is checked on its own,
          then against the others: that both sides signed each handoff, that scope only narrows, that approvals came first and were spent
          once, and what a person reviewed.
        </p>
      </div>

      <div
        className={`rounded-xl border bg-[var(--color-surface)] transition-colors ${
          dragging ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)]" : "border-[var(--color-border)]"
        }`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <div className="px-5 py-6 text-center">
          {files.length === 0 ? (
            <p className="text-sm text-[var(--color-text-faint)]">
              Drop the files here: the ledgers (<span className="font-mono">hr.json</span>, <span className="font-mono">finance.json</span>,
              …) and the key set (<span className="font-mono">keys.json</span>).
            </p>
          ) : (
            <ul className="mx-auto max-w-md space-y-1 text-left">
              {files.map((file) => (
                <li key={file.name} className="flex items-center gap-2 text-sm">
                  <FileJson className="size-3.5 text-[var(--color-text-faint)]" />
                  <span className="font-mono truncate">{file.name}</span>
                  <span className="ml-auto text-xs text-[var(--color-text-faint)]">{(file.size / 1024).toFixed(1)} KB</span>
                  <button
                    type="button"
                    onClick={() => setFiles((current) => current.filter((one) => one !== file))}
                    className="text-xs text-[var(--color-text-faint)] hover:text-[var(--color-danger)]"
                    aria-label={`Remove ${file.name}`}
                  >
                    remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border)] px-3 py-3 sm:px-4">
          <button
            type="button"
            onClick={() => pickerRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-2)] px-3 py-1.5 text-xs text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:border-[var(--color-border-strong)] transition-colors"
          >
            <FileJson className="size-3.5" />
            Open files
          </button>
          <input
            ref={pickerRef}
            type="file"
            accept="application/json,.json"
            multiple
            hidden
            onChange={(event) => {
              add(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            onClick={submit}
            disabled={pending || files.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--color-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--color-bg)] hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
          >
            {pending ? "Verifying…" : `Verify ${files.length > 0 ? files.length : ""} file${files.length === 1 ? "" : "s"}`}
            {!pending && <ArrowRight className="size-3.5" />}
          </button>
        </div>
      </div>

      <p className="text-center text-xs text-[var(--color-text-faint)]">
        The files go to this site&apos;s server, are verified there, and are not stored. To keep them on your machine, run the{" "}
        <a
          href="https://github.com/DeadpxlStudio/ModelActionProtocol/tree/main/packages/cli"
          target="_blank"
          rel="noreferrer"
          className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] underline underline-offset-2"
        >
          CLI
        </a>
        :{" "}
        <span className="inline-block font-mono text-[var(--color-text-muted)] sm:whitespace-nowrap">
          map verify hr.json finance.json payroll.json --keys keys.json
        </span>
      </p>

      <section className="space-y-3">
        <h2 className="text-[11px] uppercase tracking-[0.16em] font-mono text-[var(--color-text-muted)] text-center">
          Or open one of the specification&apos;s six cases
        </h2>
        <p className="text-center text-xs text-[var(--color-text-faint)] max-w-2xl mx-auto">
          Dana in HR asks an HR agent to move one role from Sales to Support. Finance reforecasts and waits for Omar, the controller, to
          approve the budget transfer; payroll changes the pay. Each case is that workstream, or a copy of it that is wrong in one way.
        </p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {samples.map((sample) => {
            const tone = VERDICT[sample.expect];
            return (
              <li key={sample.name}>
                <Link
                  href={{ pathname: "/workstream", query: { case: sample.name } }}
                  className="block h-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 hover:border-[var(--color-border-strong)] transition-colors"
                >
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-sm text-[var(--color-text)]">{sample.name}</span>
                    <span
                      className="rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider font-mono"
                      style={{ color: tone.color, background: tone.soft }}
                    >
                      {sample.expect}
                    </span>
                  </span>
                  <span className="mt-1 block text-xs text-[var(--color-text-muted)]">{sample.what}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
