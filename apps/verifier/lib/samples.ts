// The six cases of spec/fixtures/v0.2, served as samples. They are imported
// from the repository, not copied, so the page shows what the fixtures hold.
// Server side only: the page component reads it, no client component does.

import cases from "../../../spec/fixtures/v0.2/cases.json";
import keys from "../../../spec/fixtures/v0.2/keys.json";
import hr from "../../../spec/fixtures/v0.2/workstream/hr.json";
import finance from "../../../spec/fixtures/v0.2/workstream/finance.json";
import payroll from "../../../spec/fixtures/v0.2/workstream/payroll.json";
import payrollSide from "../../../spec/fixtures/v0.2/forged-handoff/payroll-side.json";
import deniedHr from "../../../spec/fixtures/v0.2/denied-handoff/hr.json";
import backdatedPayroll from "../../../spec/fixtures/v0.2/backdated-review/payroll.json";
import type { InFile } from "@/app/workstream/actions";

const FILES: Record<string, unknown> = {
  "keys.json": keys,
  "workstream/hr.json": hr,
  "workstream/finance.json": finance,
  "workstream/payroll.json": payroll,
  "forged-handoff/payroll-side.json": payrollSide,
  "denied-handoff/hr.json": deniedHr,
  "backdated-review/payroll.json": backdatedPayroll,
};

export interface SampleCase {
  name: string;
  what: string;
  expect: "verified" | "broken" | "inconclusive";
}

interface FixtureCase {
  name: string;
  what: string;
  ledgers: string[];
  keys: boolean;
  expect: { result: SampleCase["expect"] };
}

const all = (cases as unknown as { cases: FixtureCase[] }).cases;

export const SAMPLE_CASES: SampleCase[] = all.map((one) => ({ name: one.name, what: one.what, expect: one.expect.result }));

/** The files of one case, as the page would receive them from a person's disk. */
export function sampleFiles(name: string): InFile[] | undefined {
  const found = all.find((one) => one.name === name);
  if (found === undefined) return undefined;
  const paths = [...found.ledgers, ...(found.keys ? ["keys.json"] : [])];
  return paths.map((path) => ({
    name: path,
    base64: Buffer.from(`${JSON.stringify(FILES[path], null, 2)}\n`, "utf8").toString("base64"),
  }));
}
