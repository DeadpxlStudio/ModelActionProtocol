import { describe, expect, it } from "vitest";
import { asksForWorkstream, parseVerifyArgs } from "../args.js";
import type { VerifyArgs } from "../args.js";

function args(argv: string[]): VerifyArgs {
  const parsed = parseVerifyArgs(argv);
  if (!parsed.ok) throw new Error(`refused: ${parsed.error}`);
  return parsed.args;
}

function refusal(argv: string[]): string {
  const parsed = parseVerifyArgs(argv);
  if (parsed.ok) throw new Error(`accepted: ${JSON.stringify(parsed.args)}`);
  return parsed.error;
}

describe("map verify: reading its arguments", () => {
  it("takes one path as one ledger", () => {
    expect(args(["ledger.json"])).toEqual({ paths: ["ledger.json"], json: false, trustEmbedded: false });
  });

  it("takes --json before or after the path", () => {
    expect(args(["--json", "ledger.json"]).json).toBe(true);
    expect(args(["ledger.json", "--json"]).json).toBe(true);
    expect(args(["ledger.json", "--json"]).paths).toEqual(["ledger.json"]);
  });

  it("keeps several paths in the order given", () => {
    expect(args(["hr.json", "finance.json", "payroll.json"]).paths).toEqual(["hr.json", "finance.json", "payroll.json"]);
  });

  it("reads the key set from --keys <file> and from --keys=<file>, and does not take it for a ledger", () => {
    expect(args(["a.json", "--keys", "keys.json", "b.json"])).toEqual({
      paths: ["a.json", "b.json"],
      json: false,
      trustEmbedded: false,
      keys: "keys.json",
    });
    expect(args(["--keys=keys.json", "a.json"]).keys).toBe("keys.json");
    expect(args(["--keys=keys.json", "a.json"]).paths).toEqual(["a.json"]);
  });

  it.each([
    [["a.json", "--keys"], "at the end"],
    [["a.json", "--keys", "--json"], "followed by another option"],
    [["a.json", "--keys="], "with nothing after the equals sign"],
  ])("refuses --keys with no file (%#: %s)", (argv) => {
    expect(refusal(argv as string[])).toMatch(/--keys` needs the path/);
  });

  it("refuses --keys given twice", () => {
    expect(refusal(["a.json", "--keys", "one.json", "--keys=two.json"])).toMatch(/given twice/);
  });

  it("reads --trust-embedded", () => {
    expect(args(["a.json", "--trust-embedded"]).trustEmbedded).toBe(true);
  });

  it("refuses an option it does not know, and names it", () => {
    expect(refusal(["a.json", "--key", "keys.json"])).toBe('unknown option "--key"');
  });

  it("refuses a call with no path", () => {
    expect(refusal([])).toMatch(/requires a path/);
    expect(refusal(["--json"])).toMatch(/requires a path/);
  });

  it("takes - alone as stdin, and refuses it among files", () => {
    expect(args(["-"]).paths).toEqual(["-"]);
    expect(refusal(["-", "b.json"])).toMatch(/stdin/);
    expect(refusal(["a.json", "-"])).toMatch(/stdin/);
  });

  it("takes everything after -- as a path", () => {
    expect(args(["--json", "--", "--odd-name.json", "b.json"])).toEqual({
      paths: ["--odd-name.json", "b.json"],
      json: true,
      trustEmbedded: false,
    });
  });
});

describe("map verify: one ledger or a workstream", () => {
  it("is one ledger when it is given one path and nothing about keys", () => {
    expect(asksForWorkstream(args(["ledger.json"]))).toBe(false);
    expect(asksForWorkstream(args(["ledger.json", "--json"]))).toBe(false);
    expect(asksForWorkstream(args(["-"]))).toBe(false);
  });

  it("is a workstream when it is given several paths, a key set, or --trust-embedded", () => {
    expect(asksForWorkstream(args(["a.json", "b.json"]))).toBe(true);
    expect(asksForWorkstream(args(["a.json", "--keys", "keys.json"]))).toBe(true);
    expect(asksForWorkstream(args(["a.json", "--trust-embedded"]))).toBe(true);
  });
});
