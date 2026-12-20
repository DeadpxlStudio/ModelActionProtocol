// =============================================================================
// MAP v0.2 — reference tests (spec/SPEC-v0.2-draft.md)
//
// One workstream runs through most of this file: Dana, an HR business
// partner, asks an HR agent to move a role from Sales to Support. The HR
// agent hands the budget side to a finance agent, which holds the transfer
// for Omar, the controller, and hands the pay change on to a payroll agent.
// Three ledgers, five signers, two of them people.
//
// Every key comes from a labelled seed, and every ledger from a fixed clock,
// so a failure here reproduces byte for byte.
// =============================================================================

import { describe, it, expect, beforeAll } from "vitest";
import { createPublicKey, sign as nodeSign, createPrivateKey, verify as nodeVerify } from "node:crypto";

import { SignedLedger } from "../v2/ledger.js";
import {
  GENESIS_HASH,
  MAX_DEPTH,
  canonical,
  createSigner,
  digest,
  keySetRow,
  seal,
  shapeProblems,
  uncanonical,
} from "../v2/record.js";
import type { Content, Entry, EntryOf, KeySet, KeySetRow, LedgerExportV2, SignedRecord, Signer } from "../v2/record.js";
import { base64url, fromBase64url, keyPairFromSeed, keyProblem, signDetached, thumbprint, verifyDetached } from "../v2/sign.js";
import type { PrivateJwk, PublicJwk } from "../v2/sign.js";
import { verifyLedger, verifyWorkstream } from "../v2/verify.js";
import type { Finding } from "../v2/verify.js";

// ─── fixtures ───────────────────────────────────────────────────────────────

/** RFC 8037, Appendix A.1 and A.2. */
const RFC8037: PrivateJwk = {
  kty: "OKP",
  crv: "Ed25519",
  d: "nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
};
const RFC8037_THUMBPRINT = "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k";

const encoder = new TextEncoder();

interface Party {
  signer: Signer;
  row: KeySetRow;
  publicJwk: PublicJwk;
  privateJwk: PrivateJwk;
}

async function party(id: string, type: "agent" | "human" | "service"): Promise<Party> {
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`map-v0.2-test-key:${id}`)));
  const { publicJwk, privateJwk } = await keyPairFromSeed(seed);
  const signer = createSigner({ id, type }, privateJwk);
  return { signer, row: keySetRow(signer, publicJwk), publicJwk, privateJwk };
}

function clockFrom(start: string, stepMs = 1000): () => string {
  let now = Date.parse(start);
  return () => {
    const stamp = new Date(now).toISOString();
    now += stepMs;
    return stamp;
  };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const at = (finding: Finding): string => `${finding.check}@${finding.ledger}#${finding.sequence ?? "-"}`;
const failed = (result: { failures: Finding[] }): string[] => result.failures.map(at);
const unchecked = (result: { unchecked: Finding[] }): string[] => result.unchecked.map(at);

let dana: Party;
let omar: Party;
let hr: Party;
let fin: Party;
let pay: Party;
let keys: KeySet;

beforeAll(async () => {
  [dana, omar, hr, fin, pay] = await Promise.all([
    party("dana@example.com", "human"),
    party("omar@example.com", "human"),
    party("hr-agent", "agent"),
    party("finance-agent", "agent"),
    party("payroll-agent", "agent"),
  ]);
  keys = { keys: [dana.row, omar.row, hr.row, fin.row, pay.row] };
});

const SCOPE = ["updateHeadcountPlan", "reforecastBudget", "postBudgetTransfer", "updatePayrollRecord"];
const TRANSFER = { amount: 94000, from: "Sales", to: "Support" };

/** The clean workstream. Each call builds it again, so a test can go on writing to it. */
async function workstream() {
  const clock = clockFrom("2027-01-11T09:00:00.000Z");
  const hrL = new SignedLedger("hr", clock);
  const finL = new SignedLedger("finance", clock);
  const payL = new SignedLedger("payroll", clock);

  // Dana asks; the HR agent takes it up and changes the plan.
  const root = await hrL.handoff(dana.signer, {
    to: { id: "hr-agent" },
    task: { change: "move 1 FTE", from: "Sales", to: "Support", effective: "2027-02-01" },
    scope: SCOPE,
    approval: ["postBudgetTransfer"],
    goal: "Move one role from Sales to Support from 1 February",
  });
  await hrL.accept(hr.signer, { record: root });
  const plan = await hrL.action(hr.signer, {
    tool: "updateHeadcountPlan",
    input: { from: "Sales", to: "Support", fte: 1 },
    output: { planVersion: 42 },
    before: { sales: 12, support: 7 },
    after: { sales: 11, support: 8 },
    reversal: { strategy: "RESTORE", captured: { sales: 12, support: 7 } },
    critic: { verdict: "PASS", reason: "matches the request" },
    task: root,
  });

  // HR hands the budget side to finance, with less than it was handed.
  const toFin = await hrL.handoff(hr.signer, {
    to: { id: "finance-agent" },
    task: { reforecast: { from: "Sales", to: "Support", fte: 1 }, planVersion: 42 },
    scope: ["reforecastBudget", "postBudgetTransfer", "updatePayrollRecord"],
    approval: ["postBudgetTransfer"],
    under: root,
  });
  await finL.accept(fin.signer, { record: toFin, head: hrL.newest });
  await finL.action(fin.signer, {
    tool: "reforecastBudget",
    input: { fte: 1 },
    output: { delta: 94000 },
    before: { sales: 1200000, support: 700000 },
    after: { sales: 1106000, support: 794000 },
    critic: { verdict: "PASS", reason: "totals unchanged" },
    task: toFin,
  });

  // The transfer needs a person: held, approved by Omar, then run.
  const held = await finL.action(fin.signer, {
    tool: "postBudgetTransfer",
    input: TRANSFER,
    outcome: "held",
    before: { posted: false },
    reversal: { strategy: "ESCALATE" },
    task: toFin,
  });
  const approval = await finL.approve(omar.signer, held, "approved", "within the Q1 envelope");
  const transfer = await finL.action(fin.signer, {
    tool: "postBudgetTransfer",
    input: TRANSFER,
    output: { journal: "JE-1181" },
    before: { posted: false },
    after: { posted: true },
    reversal: { strategy: "ESCALATE" },
    approval,
    task: toFin,
  });

  // Finance hands the pay change to payroll, with less again.
  const toPay = await finL.handoff(fin.signer, {
    to: { id: "payroll-agent" },
    task: { costCentre: { employee: "E-2291", from: "CC-SALES", to: "CC-SUPPORT" } },
    scope: ["updatePayrollRecord"],
    under: toFin,
  });
  await payL.accept(pay.signer, { record: toPay, head: finL.newest });
  const payChange = await payL.action(pay.signer, {
    tool: "updatePayrollRecord",
    input: { employee: "E-2291", costCentre: "CC-SUPPORT" },
    output: { ok: true },
    before: { costCentre: "CC-SALES" },
    after: { costCentre: "CC-SUPPORT" },
    reversal: { strategy: "RESTORE", captured: { costCentre: "CC-SALES" } },
    critic: { verdict: "PASS", reason: "one record, as asked" },
    task: toPay,
  });
  const payDone = await payL.return(pay.signer, toPay, { status: "completed", result: { employee: "E-2291" } });
  await payL.close(pay.signer);

  // Results travel back up, and two people look.
  await finL.acceptResult(fin.signer, { record: payDone, head: payL.newest }, toPay);
  const finDone = await finL.return(fin.signer, toFin, { status: "completed", result: { journal: "JE-1181" } });
  await finL.review(omar.signer, { from: 0, to: finL.getRecords().length - 1, verdict: "accepted" });
  await finL.close(fin.signer);

  await hrL.acceptResult(hr.signer, { record: finDone, head: finL.newest }, toFin);
  const hrDone = await hrL.return(hr.signer, root, { status: "completed", result: { planVersion: 42 } });
  await hrL.acceptResult(dana.signer, { record: hrDone }, root);
  await hrL.review(dana.signer, { from: 0, to: hrL.getRecords().length - 1, verdict: "accepted" });
  await hrL.close(hr.signer);

  return {
    clock, hrL, finL, payL,
    root, plan, toFin, held, approval, transfer, toPay, payChange, payDone, finDone, hrDone,
    exports: (): [LedgerExportV2, LedgerExportV2, LedgerExportV2] => [hrL.export(), finL.export(), payL.export()],
  };
}

/** A finance ledger that has taken up a task and done nothing under it yet. */
async function financeAtWork(handoff: Partial<Parameters<SignedLedger["handoff"]>[1]> = {}) {
  const clock = clockFrom("2027-02-01T09:00:00.000Z");
  const hrL = new SignedLedger("hr", clock);
  const finL = new SignedLedger("finance", clock);
  const task = await hrL.handoff(hr.signer, {
    to: { id: "finance-agent" },
    task: { reforecast: "Q1" },
    scope: ["reforecastBudget", "postBudgetTransfer"],
    approval: ["postBudgetTransfer"],
    ...handoff,
  });
  await finL.accept(fin.signer, { record: task, head: hrL.newest });
  return { clock, hrL, finL, task, exports: (): LedgerExportV2[] => [hrL.export(), finL.export()] };
}

/**
 * A ledger rebuilt from entries, as someone holding every signer's key could
 * rebuild it: each entry re-linked to the one before and signed again.
 */
async function rebuilt(
  id: string,
  rows: Array<{ entry: Entry; content?: Content }>,
  signers: Signer[]
): Promise<LedgerExportV2> {
  const records: SignedRecord[] = [];
  for (const [i, row] of rows.entries()) {
    const signer = signers.find((candidate) => candidate.actor.id === row.entry.actor.id);
    if (signer === undefined) throw new Error(`no key for ${row.entry.actor.id}`);
    const entry = { ...row.entry, ledger: id, sequence: i, parentHash: records[i - 1]?.hash ?? GENESIS_HASH } as Entry;
    records.push(await seal(entry, signer, row.content));
  }
  return { protocol: "map", version: "0.2.0", ledger: id, records };
}

// ─── signatures ─────────────────────────────────────────────────────────────

describe("v0.2 signatures (§6)", () => {
  it("derives the RFC 7638 thumbprint that RFC 8037 A.3 gives", () => {
    expect(thumbprint(RFC8037)).toBe(RFC8037_THUMBPRINT);
  });

  it("turns the RFC 8037 seed into the RFC 8037 key", async () => {
    const pair = await keyPairFromSeed(fromBase64url(RFC8037.d));
    expect(pair.publicJwk).toEqual({ kty: "OKP", crv: "Ed25519", x: RFC8037.x });
    expect(pair.privateJwk.d).toBe(RFC8037.d);
    await expect(keyPairFromSeed(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
  });

  it("writes a detached compact JWS whose header is canonical JSON", async () => {
    const sig = await signDetached('{"a":1}', RFC8037, RFC8037_THUMBPRINT);
    const [header, payload, signature] = sig.split(".");
    expect(payload).toBe("");
    expect(new TextDecoder().decode(fromBase64url(header))).toBe(
      `{"alg":"Ed25519","kid":"${RFC8037_THUMBPRINT}"}`
    );
    expect(fromBase64url(signature)).toHaveLength(64);
  });

  it("signs the standard JWS signing input, as another implementation reads it", async () => {
    const payload = canonical({ kind: "ACTION", n: 1 });
    const sig = await signDetached(payload, RFC8037, RFC8037_THUMBPRINT);
    const [header, , signature] = sig.split(".");
    const input = Buffer.from(`${header}.${base64url(encoder.encode(payload))}`);
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: RFC8037.x }, format: "jwk" });
    expect(nodeVerify(null, input, key, Buffer.from(fromBase64url(signature)))).toBe(true);
  });

  it("gives the same signature every time (known answer)", async () => {
    const sig = await signDetached("MAP v0.2 known-answer test", RFC8037, RFC8037_THUMBPRINT);
    expect(sig).toBe(await signDetached("MAP v0.2 known-answer test", RFC8037, RFC8037_THUMBPRINT));
    expect(sig).toMatchInlineSnapshot(`"eyJhbGciOiJFZDI1NTE5Iiwia2lkIjoia1ByS19xbXhWV2FZVkE5d3dCRjZJdW8zdlZ6ejdUeEhDVHdYQnlnclM0ayJ9..Wi9nfCGXLkoMSwAvQ-M4PaJQqZRSaV9A9Q5upwDk9aPKWQMxvwYAVxVeRyQttpp-aZh_KNOCHetZHY41jliiCw"`);
    expect((await verifyDetached(sig, "MAP v0.2 known-answer test", RFC8037, RFC8037_THUMBPRINT)).ok).toBe(true);
  });

  it('accepts the older "EdDSA" name for the same algorithm', async () => {
    const header = base64url(encoder.encode('{"alg":"EdDSA","kid":"k"}'));
    const input = Buffer.from(`${header}.${base64url(encoder.encode("payload"))}`);
    const key = createPrivateKey({ key: { ...RFC8037 }, format: "jwk" });
    const sig = `${header}..${base64url(new Uint8Array(nodeSign(null, input, key)))}`;
    expect(await verifyDetached(sig, "payload", RFC8037, "k")).toEqual({ ok: true });
  });

  describe("refuses", () => {
    let good: string;
    let other: PublicJwk;
    const header = (value: unknown): string => base64url(encoder.encode(JSON.stringify(value)));
    beforeAll(async () => {
      good = await signDetached("payload", RFC8037, "k");
      other = pay.publicJwk;
    });
    const signature = (): string => good.split(".")[2];

    it.each([
      ["a changed payload", () => verifyDetached(good, "payload!", RFC8037, "k"), /does not match/],
      ["another key", () => verifyDetached(good, "payload", other, "k"), /does not match/],
      ["another kid", () => verifyDetached(good, "payload", RFC8037, "other"), /kid differs/],
      ["a JWS that carries its payload", () => verifyDetached(good.replace("..", ".cGF5bG9hZA."), "payload", RFC8037, "k"), /not a detached/],
      ["two parts", () => verifyDetached(good.replace("..", "."), "payload", RFC8037, "k"), /not a detached/],
      ["a signature that is not base64url", () => verifyDetached(`${good.split(".")[0]}..***`, "payload", RFC8037, "k"), /not base64url/],
      ["a short signature", () => verifyDetached(`${good.split(".")[0]}..${base64url(fromBase64url(signature()).slice(0, 63))}`, "payload", RFC8037, "k"), /not 64 bytes/],
      ["a padded signature", () => verifyDetached(`${good}=`, "payload", RFC8037, "k"), /not base64url/],
      ["a key that is too short", () => verifyDetached(good, "payload", { kty: "OKP", crv: "Ed25519", x: base64url(new Uint8Array(31)) }, "k"), /32 bytes/],
      ["a padded key", () => verifyDetached(good, "payload", { kty: "OKP", crv: "Ed25519", x: `${RFC8037.x}=` }, "k"), /could not be used/],
      ["another algorithm", () => verifyDetached(`${header({ alg: "ES256", kid: "k" })}..${signature()}`, "payload", RFC8037, "k"), /is not Ed25519/],
      ['"alg": "none"', () => verifyDetached(`${header({ alg: "none", kid: "k" })}..${signature()}`, "payload", RFC8037, "k"), /is not Ed25519/],
      ["a crit header", () => verifyDetached(`${header({ alg: "Ed25519", kid: "k", crit: ["b64"] })}..${signature()}`, "payload", RFC8037, "k"), /crit or b64/],
      ["an unencoded payload header", () => verifyDetached(`${header({ alg: "Ed25519", kid: "k", b64: false })}..${signature()}`, "payload", RFC8037, "k"), /crit or b64/],
      ["a header that is not an object", () => verifyDetached(`${header(["Ed25519"])}..${signature()}`, "payload", RFC8037, "k"), /not a JSON object/],
      ["a key of another type", () => verifyDetached(good, "payload", { kty: "EC", crv: "P-256", x: RFC8037.x } as unknown as PublicJwk, "k"), /not an Ed25519/],
      ["a key that is not a point", () => verifyDetached(good, "payload", { kty: "OKP", crv: "Ed25519", x: "AAAA" }, "k"), /could not be used|does not match/],
    ])("%s", async (_label, run, reason) => {
      const result = await run();
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toMatch(reason);
    });

    // §6 — a header has one spelling. Each of these is signed with the right
    // key over the header as written, so only the header's spelling is wrong.
    // A verifier that parsed the header would take most of them, and two
    // parsers would not take the same ones: Python's refuses the member of
    // five thousand digits that ECMAScript's reads as Infinity.
    it.each([
      ["a header with a third member", '{"alg":"Ed25519","kid":"k","typ":"JWT"}'],
      ["a header with its members in another order", '{"kid":"k","alg":"Ed25519"}'],
      ["a header with white space", '{"alg":"Ed25519", "kid":"k"}'],
      ["a header with a line end after it", '{"alg":"Ed25519","kid":"k"}\n'],
      ["a header with an escape where a letter would do", '{"alg":"Ed2551\\u0039","kid":"k"}'],
      ["a header that gives alg twice, the right one last", '{"alg":"none","alg":"Ed25519","kid":"k"}'],
      ["a header with a member of five thousand digits", `{"alg":"Ed25519","kid":"k","n":1${"0".repeat(4999)}}`],
      ["a header with a member nested two thousand deep", `{"alg":"Ed25519","kid":"k","n":${"[".repeat(2000)}${"]".repeat(2000)}}`],
      ["a header behind a byte order mark", '\ufeff{"alg":"Ed25519","kid":"k"}'],
    ])("%s, signed with the right key", async (_label, text) => {
      const head = base64url(encoder.encode(text));
      const input = Buffer.from(`${head}.${base64url(encoder.encode("payload"))}`);
      const key = createPrivateKey({ key: { ...RFC8037 }, format: "jwk" });
      const sig = `${head}..${base64url(new Uint8Array(nodeSign(null, input, key)))}`;
      const result = await verifyDetached(sig, "payload", RFC8037, "k");
      expect(result.ok).toBe(false);
      expect(result.ok === false && result.reason).toMatch(/header/);
    });

    it("the two headers §6 allows, and nothing between them", async () => {
      for (const alg of ["Ed25519", "EdDSA"]) {
        const head = base64url(encoder.encode(`{"alg":"${alg}","kid":"k\u00e9\ud83d\udd11"}`));
        const input = Buffer.from(`${head}.${base64url(encoder.encode("payload"))}`);
        const key = createPrivateKey({ key: { ...RFC8037 }, format: "jwk" });
        const sig = `${head}..${base64url(new Uint8Array(nodeSign(null, input, key)))}`;
        expect(await verifyDetached(sig, "payload", RFC8037, "k\u00e9\ud83d\udd11")).toEqual({ ok: true });
      }
    });

    // base64url leaves bits unused in the last character: 4 of them after 64
    // bytes, 2 after 32. A lenient decoder ignores them, so sixteen strings
    // would stand for one signature. Only the one with those bits at zero does.
    it("a signature or a key spelled a second way", async () => {
      const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      const respell = (text: string): string => text.slice(0, -1) + ALPHABET[ALPHABET.indexOf(text.slice(-1)) ^ 1];
      const [head, , sig] = good.split(".");

      const sigAgain = respell(sig);
      expect(sigAgain).not.toBe(sig);
      expect(Buffer.from(sigAgain, "base64url").equals(Buffer.from(sig, "base64url"))).toBe(true);
      const bySig = await verifyDetached(`${head}..${sigAgain}`, "payload", RFC8037, "k");
      expect(bySig.ok === false && bySig.reason).toMatch(/not base64url/);

      const keyAgain = respell(RFC8037.x);
      expect(Buffer.from(keyAgain, "base64url").equals(Buffer.from(RFC8037.x, "base64url"))).toBe(true);
      const byKey = await verifyDetached(good, "payload", { kty: "OKP", crv: "Ed25519", x: keyAgain }, "k");
      expect(byKey.ok === false && byKey.reason).toMatch(/could not be used/);

      expect(fromBase64url("QQ")).toEqual(new Uint8Array([0x41]));
      expect(() => fromBase64url("QR")).toThrow(/canonical/);
    });
  });
});

// ─── keys ───────────────────────────────────────────────────────────────────

describe("which 32 bytes are a key (§7)", () => {
  const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
  const NEUTRAL = `01${"00".repeat(31)}`;

  it.each([
    // RFC 8032 §7.1
    ["RFC 8032 test 1", "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"],
    ["RFC 8032 test 2", "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"],
    ["RFC 8032 test 3", "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025"],
    ["RFC 8032 test SHA(abc)", "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf"],
    ["the base point (y = 4/5)", "5866666666666666666666666666666666666666666666666666666666666666"],
  ])("takes %s", (_name, key) => {
    expect(keyProblem(hex(key))).toBeUndefined();
  });

  it("takes the RFC 8037 key, and every key this platform generates", async () => {
    expect(keyProblem(fromBase64url(RFC8037.x))).toBeUndefined();
    for (let n = 0; n < 20; n++) {
      const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
      expect(keyProblem(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))).toBeUndefined();
    }
  });

  // The eight points of small order, with the encodings a lenient decoder
  // also takes for them. The two of order 8 are the values libsodium lists.
  it.each([
    ["the neutral element (order 1)", NEUTRAL, /prime order/],
    ["y = -1 (order 2)", `ec${"ff".repeat(30)}7f`, /prime order/],
    ["y = 0 (order 4)", "00".repeat(32), /prime order/],
    ["y = 0, the other sign (order 4)", `${"00".repeat(31)}80`, /prime order/],
    ["a point of order 8", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", /prime order/],
    ["a point of order 8, the other sign", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85", /prime order/],
    ["the other point of order 8", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", /prime order/],
    ["the other point of order 8, the other sign", "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa", /prime order/],
    ["the neutral element with the sign of x set", `01${"00".repeat(30)}80`, /canonical encoding/],
    ["the neutral element spelled y = p + 1", `ee${"ff".repeat(30)}7f`, /canonical encoding/],
    ["y = 0 spelled y = p", `ed${"ff".repeat(30)}7f`, /canonical encoding/],
    ["y = 2, which is not on the curve", `02${"00".repeat(31)}`, /canonical encoding/],
    ["31 bytes", "00".repeat(31), /32 bytes/],
    ["33 bytes", "00".repeat(33), /32 bytes/],
  ])("refuses %s", (_name, key, reason) => {
    expect(keyProblem(hex(key))).toMatch(reason);
  });

  it("refuses a key that is a real key plus a point of small order", async () => {
    // The sum is on the curve and not of small order; it is outside the
    // prime-order subgroup, where a signature can be made to verify under
    // one rule for the equation and fail under another.
    const { ed25519 } = await import("./helpers/edwards.js");
    const real = ed25519.decode(hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"))!;
    const small = ed25519.decode(hex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"))!;
    const mixed = ed25519.encode(ed25519.add(real, small));
    expect(keyProblem(mixed)).toMatch(/prime order/);
    expect(keyProblem(ed25519.encode(real))).toBeUndefined();
  });

  // What the rule is for. Under the neutral element, R = the neutral element
  // and S = 0 satisfy the verification equation for every message, so this
  // one signature "signs" any entry at all. OpenSSL takes it; a verifier
  // built on OpenSSL alone would report the ledger verified.
  it("does not let a key of small order sign a ledger", async () => {
    const universal: PublicJwk = { kty: "OKP", crv: "Ed25519", x: base64url(hex(NEUTRAL)) };
    const anyone = createSigner({ id: "controller@example.com", type: "human", kid: "weak" }, RFC8037);
    const forged = (await seal(
      {
        v: "0.2",
        ledger: "forged",
        sequence: 0,
        parentHash: GENESIS_HASH,
        timestamp: "2027-02-01T09:00:00.000Z",
        kind: "HEAD",
        actor: anyone.actor,
        lineage: [anyone.actor.id],
        body: {},
      } as EntryOf<"HEAD">,
      anyone
    )) as SignedRecord;
    forged.sig = `${forged.sig.split(".")[0]}..${base64url(hex(NEUTRAL + "00".repeat(32)))}`;
    const keys: KeySet = { keys: [{ kid: "weak", actor: { id: "controller@example.com", type: "human" }, jwk: universal }] };

    // The platform's own Ed25519 takes the signature, for this message and for any other.
    const raw = await crypto.subtle.importKey("raw", hex(NEUTRAL) as BufferSource, "Ed25519", false, ["verify"]);
    const [header, , signature] = forged.sig.split(".");
    for (const payload of [canonical(forged.entry), "anything at all"]) {
      const input = encoder.encode(`${header}.${base64url(encoder.encode(payload))}`);
      expect(await crypto.subtle.verify("Ed25519", raw, fromBase64url(signature) as BufferSource, input as BufferSource)).toBe(true);
    }

    const result = await verifyLedger({ protocol: "map", version: "0.2.0", ledger: "forged", records: [forged] }, keys);
    expect(result.result).toBe("broken");
    expect(result.failures.map(({ check, sequence }) => [check, sequence])).toEqual([["signature", 0]]);
    expect(result.failures[0].message).toMatch(/binds nobody/);
  });
});

// ─── records ────────────────────────────────────────────────────────────────

describe("v0.2 records (§3–§5)", () => {
  it("digests the canonical form, so key order does not matter", () => {
    expect(digest({ a: 1, b: [1, 2] })).toBe(digest({ b: [1, 2], a: 1 }));
    expect(digest({ a: 1 })).not.toBe(digest({ a: 1.5 }));
    expect(digest(null)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => digest(undefined)).toThrow(/undefined/);
  });

  describe("a value with no canonical form (§5)", () => {
    const nested = (levels: number): unknown => {
      let value: unknown = 1;
      for (let n = 0; n < levels; n++) value = [value];
      return value;
    };

    it.each([
      ["a lone surrogate", "\ud800", /not well-formed Unicode/],
      ["a low surrogate before a high one", "\udc00\ud800", /not well-formed Unicode/],
      ["a lone surrogate in a member name", { "\udfff": 1 }, /not well-formed Unicode/],
      ["a number that is not finite", { a: [Infinity] }, /Infinity/],
      ["NaN", [NaN], /NaN/],
      ["65 levels of nesting", nested(MAX_DEPTH + 1), /deeper than 64 levels/],
    ])("refuses %s", (_name, value, message) => {
      expect(() => canonical(value)).toThrow(message);
      expect(() => digest(value)).toThrow(message);
    });

    it("takes what JSON takes", () => {
      expect(canonical("\ud83d\ude00")).toBe('"😀"');
      expect(canonical(nested(MAX_DEPTH))).toHaveLength(2 * MAX_DEPTH + 1);
      // a writer's values are JavaScript values: what JSON.stringify leaves out is left out
      expect(digest({ a: 1, b: undefined })).toBe(digest({ a: 1 }));
      expect(digest({ at: new Date(0) })).toBe(digest({ at: "1970-01-01T00:00:00.000Z" }));
    });

    it("is told apart from a value that has one, without throwing", () => {
      expect(uncanonical({ a: ["ok", 1.5, null, true, { b: "😀" }] })).toBeUndefined();
      expect(uncanonical(JSON.parse('{"a": 1e400}'))).toMatch(/not finite/);
      expect(uncanonical(JSON.parse('["\\ud800"]'))).toMatch(/not well-formed/);
      expect(uncanonical(JSON.parse("[".repeat(5000) + "]".repeat(5000)))).toMatch(/deeper than 64/);
      expect(uncanonical({ at: new Date(0) })).toMatch(/not JSON/);
      expect(uncanonical(10n)).toMatch(/not JSON/);
    });
  });

  it("hashes and signs the whole entry", async () => {
    const { plan } = await workstream();
    expect(plan.hash).toBe(digest(plan.entry));
    expect(await verifyDetached(plan.sig, canonical(plan.entry), hr.publicJwk, hr.signer.actor.kid)).toEqual({ ok: true });
  });

  it("will not seal an entry for someone else", async () => {
    const { plan } = await workstream();
    await expect(seal(plan.entry, fin.signer)).rejects.toThrow(/not the signer/);
  });

  describe("shape", () => {
    let base: EntryOf<"ACTION">;
    let handoff: EntryOf<"HANDOFF">;
    let approval: EntryOf<"APPROVAL">;
    let review: EntryOf<"REVIEW">;
    let accept: EntryOf<"ACCEPT">;
    let answer: EntryOf<"RETURN">;
    beforeAll(async () => {
      const w = await workstream();
      base = w.plan.entry;
      handoff = w.toFin.entry;
      approval = w.approval.entry;
      accept = w.finL.getRecords()[0].entry as EntryOf<"ACCEPT">;
      answer = w.finDone.entry;
      review = w.finL.getRecords().find((record) => record.entry.kind === "REVIEW")!.entry as EntryOf<"REVIEW">;
    });

    it("accepts what the ledger writes", async () => {
      const { hrL, finL, payL } = await workstream();
      for (const record of [...hrL.getRecords(), ...finL.getRecords(), ...payL.getRecords()]) {
        expect(shapeProblems(record.entry)).toEqual([]);
      }
    });

    it.each([
      ["an unknown member", () => ({ ...base, extra: 1 }), /extra|Unrecognized/i],
      ["an unknown kind", () => ({ ...base, kind: "NOTE" }), /kind/],
      ["another version", () => ({ ...base, v: "0.3" }), /v:/],
      ["a timestamp with an offset", () => ({ ...base, timestamp: "2027-01-11T09:00:00.000+00:00" }), /timestamp/],
      ["a timestamp without milliseconds", () => ({ ...base, timestamp: "2027-01-11T09:00:00Z" }), /timestamp/],
      ["an uppercase digest", () => ({ ...base, parentHash: "A".repeat(64) }), /parentHash/],
      ["an empty lineage", () => ({ ...base, lineage: [] }), /lineage/],
      ["a lineage that does not end with the actor", () => ({ ...base, lineage: ["hr-agent", "someone-else"] }), /lineage: the last element/],
      ["an actor with no key id", () => ({ ...base, actor: { id: "hr-agent", type: "agent" } }), /actor\.kid/],
      ["an actor of an unknown type", () => ({ ...base, actor: { ...base.actor, type: "robot" } }), /actor\.type/],
      ["a held action with an output", () => ({ ...base, body: { ...base.body, outcome: "held", stateAfter: base.body.stateBefore } }), /a held action has no output/],
      ["a held action that changed the state", () => ({ ...base, body: { ...base.body, outcome: "held", output: undefined } }), /leaves the state as it was/],
      ["a value where a digest belongs", () => ({ ...base, body: { ...base.body, input: { fte: 1 } } }), /body\.input/],
      ["a scope that names a tool twice", () => ({ ...handoff, body: { ...handoff.body, scope: ["a", "a"], approval: [] } }), /body\.scope: duplicates/],
      ["an approval list outside the scope", () => ({ ...handoff, body: { ...handoff.body, scope: ["a"], approval: ["b"] } }), /not in body\.scope/],
      ["an approval signed by an agent", () => ({ ...approval, actor: base.actor, lineage: [base.actor.id] }), /an approval is signed by a human/],
      ["a review signed by an agent", () => ({ ...review, actor: base.actor, lineage: [base.actor.id] }), /a review is signed by a human/],
      ["a review that ends before it starts", () => ({ ...review, body: { ...review.body, from: 3, to: 1 } }), /earlier than body\.from/],
      ["an acceptance of a task under another task", () => ({ ...accept, intent: { taskRef: "0".repeat(64) } }), /must equal body\.accepts/],
      ["a return under another task", () => ({ ...answer, intent: { taskRef: "0".repeat(64) } }), /must equal body\.handoff/],
      ["a head that is closed with false", () => ({ ...base, kind: "HEAD", body: { final: false }, intent: undefined }), /final/],
    ])("refuses %s", (_label, make, problem) => {
      const problems = shapeProblems(JSON.parse(JSON.stringify(make())));
      expect(problems.join("\n")).toMatch(problem);
    });

    it("counts a ledger id in code points: 128 of any character, and no more", () => {
      const named = (id: string): unknown => ({ ...base, ledger: id });
      expect(shapeProblems(named("a".repeat(128)))).toEqual([]);
      expect(shapeProblems(named("😀".repeat(128)))).toEqual([]); // 256 UTF-16 units, 512 bytes
      expect(shapeProblems(named("a".repeat(129))).join()).toMatch(/^ledger: /);
      expect(shapeProblems(named("😀".repeat(129))).join()).toMatch(/^ledger: /);
      expect(shapeProblems(named("")).join()).toMatch(/^ledger: /);
    });
  });
});

// ─── writing a ledger ───────────────────────────────────────────────────────

describe("v0.2 ledger (§3)", () => {
  it("links each entry to the one before", async () => {
    const { finL } = await workstream();
    const records = finL.getRecords();
    expect(records[0].entry.parentHash).toBe(GENESIS_HASH);
    records.forEach((record, i) => {
      expect(record.entry.sequence).toBe(i);
      expect(record.entry.ledger).toBe("finance");
      if (i > 0) expect(record.entry.parentHash).toBe(records[i - 1].hash);
    });
    expect(finL.head).toBe(records[records.length - 1].hash);
  });

  it("never writes a timestamp earlier than its parent's", async () => {
    const times = ["2027-01-01T00:00:05.000Z", "2027-01-01T00:00:01.000Z", "2027-01-01T00:00:09.000Z"];
    const ledger = new SignedLedger("clock", () => times.shift()!);
    const input = { tool: "noop", input: {}, before: {}, after: {} };
    const stamps = [];
    for (let i = 0; i < 3; i++) stamps.push((await ledger.action(pay.signer, input)).entry.timestamp);
    expect(stamps).toEqual(["2027-01-01T00:00:05.000Z", "2027-01-01T00:00:05.000Z", "2027-01-01T00:00:09.000Z"]);
  });

  it("takes appends one at a time, however they are started", async () => {
    const ledger = new SignedLedger("finance", clockFrom("2027-01-11T09:00:00.000Z"));
    const act = (n: number) =>
      ledger.action(fin.signer, { tool: "reforecastBudget", input: { n }, before: { n }, after: { n: n + 1 } });
    // Started together: signing is asynchronous, and each has to wait for the one before it.
    const written = await Promise.all([act(0), act(1), act(2), act(3)]);
    expect(written.map((record) => record.entry.sequence)).toEqual([0, 1, 2, 3]);
    expect(ledger.getRecords().map((record) => record.hash)).toEqual(written.map((record) => record.hash));
    expect(await verifyLedger(ledger.export(), keys)).toMatchObject({ result: "verified", records: 4 });
  });

  it("goes on after an append that fails", async () => {
    const ledger = new SignedLedger("finance", clockFrom("2027-01-11T09:00:00.000Z"));
    const refused = ledger.append(fin.signer, { kind: "HEAD", body: { final: false } as never });
    const next = ledger.checkpoint(fin.signer);
    await expect(refused).rejects.toThrow(/malformed HEAD/);
    expect((await next).entry.sequence).toBe(0);
    expect(ledger.getRecords()).toHaveLength(1);
  });

  it("writes nothing once it is closed", async () => {
    const { payL } = await workstream();
    expect(payL.closed).toBe(true);
    const before = payL.getRecords().length;
    await expect(payL.checkpoint(pay.signer)).rejects.toThrow(/closed/);
    expect(payL.getRecords()).toHaveLength(before);
  });

  it("does not write a malformed entry", async () => {
    const { finL, held } = await financeHolding();
    const before = finL.getRecords().length;
    // an approval is a person's to sign
    await expect(finL.approve(fin.signer, held, "approved")).rejects.toThrow(/signed by a human/);
    expect(finL.getRecords()).toHaveLength(before);
  });

  it("comes back from its export unchanged", async () => {
    const { finL, clock } = await workstream();
    const exported = clone(finL.export());
    const again = SignedLedger.from(exported, clock);
    expect(again.export()).toEqual(exported);
    expect(again.closed).toBe(true);
  });

  it("carries the values an entry commits to, unless told to withhold them", async () => {
    const ledger = new SignedLedger("values", clockFrom("2027-01-01T00:00:00.000Z"));
    const salary = { employee: "E-2291", salary: 131000 };
    const open = await ledger.action(pay.signer, { tool: "setSalary", input: salary, before: {}, after: {} });
    const sealed = await ledger.action(pay.signer, { tool: "setSalary", input: salary, before: {}, after: {}, withhold: true });

    expect(open.content?.values?.[digest(salary)]).toEqual(salary);
    expect(sealed.content).toBeUndefined();
    expect(sealed.entry.body.input).toBe(digest(salary));
    expect((await verifyLedger(ledger.export(), keys)).result).toBe("verified");
  });
});

/** Finance, with the transfer held and nobody asked yet. */
async function financeHolding() {
  const work = await financeAtWork();
  const held = await work.finL.action(fin.signer, {
    tool: "postBudgetTransfer",
    input: TRANSFER,
    outcome: "held",
    before: { posted: false },
    reversal: { strategy: "ESCALATE" },
    task: work.task,
  });
  return { ...work, held };
}

const post = (task: SignedRecord<"HANDOFF">, approval?: SignedRecord<"APPROVAL">, input: unknown = TRANSFER) => ({
  tool: "postBudgetTransfer",
  input,
  output: { journal: "JE-1181" },
  before: { posted: false },
  after: { posted: true },
  reversal: { strategy: "ESCALATE" as const },
  task,
  ...(approval === undefined ? {} : { approval }),
});

// ─── one ledger ─────────────────────────────────────────────────────────────

describe("v0.2 verifying one ledger (§8)", () => {
  it("verifies each ledger of the workstream on its own", async () => {
    const { exports } = await workstream();
    for (const exported of exports()) {
      const result = await verifyLedger(exported, keys);
      expect(result).toMatchObject({ result: "verified", closed: true, failures: [], unchecked: [] });
      expect(result.records).toBe(exported.records.length);
    }
  });

  it("reads a ledger that has been through JSON", async () => {
    const { exports } = await workstream();
    const result = await verifyLedger(JSON.parse(JSON.stringify(exports()[1])), keys);
    expect(result.result).toBe("verified");
  });

  describe("names the check that fails", () => {
    let finance: LedgerExportV2;
    beforeAll(async () => {
      finance = (await workstream()).exports()[1];
    });

    it.each<[string, (exported: LedgerExportV2) => void, string[]]>([
      ["another protocol", (e) => void ((e as { protocol: string }).protocol = "pam"), ["envelope@finance#-"]],
      ["a v0.1 envelope", (e) => void (e.version = "0.1.0"), ["envelope@finance#-"]],
      ["no records", (e) => void delete (e as Partial<LedgerExportV2>).records, ["envelope@finance#-"]],
      ["a record with an unknown member", (e) => void ((e.records[2] as unknown as Record<string, unknown>).status = "ROLLED_BACK"), ["shape@finance#2"]],
      ["an entry with an unknown member", (e) => void ((e.records[2].entry as unknown as Record<string, unknown>).approvedBy = "omar"), ["shape@finance#2"]],
      ["an envelope that names another ledger", (e) => void (e.ledger = "payroll"), ["ledger@payroll#0"]],
      ["a record taken out of the middle", (e) => void e.records.splice(2, 1), ["sequence@finance#2", "chain@finance#2"]],
      ["two records swapped", (e) => void ([e.records[1], e.records[2]] = [e.records[2], e.records[1]]), ["sequence@finance#1", "chain@finance#1"]],
      ["a changed entry", (e) => void (e.records[1].entry.timestamp = "2027-01-11T09:00:04.001Z"), ["hash@finance#1", "signature@finance#1"]],
      [
        "a changed actor",
        (e) => {
          e.records[3].entry.actor.id = "dana@example.com";
          e.records[3].entry.lineage = ["dana@example.com"];
        },
        ["hash@finance#3", "signature@finance#3"],
      ],
      // a lineage that no longer ends with the actor is malformed before it is anything else
      ["a changed actor and nothing else", (e) => void (e.records[3].entry.actor.id = "dana@example.com"), ["lineage@finance#3"]],
      [
        "a changed entry with its hash put right",
        (e) => {
          const last = e.records[e.records.length - 1];
          last.entry.timestamp = "2027-06-01T00:00:00.000Z";
          last.hash = digest(last.entry);
        },
        ["signature@finance#9"],
      ],
      [
        "a changed value",
        (e) => {
          const values = e.records[4].content!.values!;
          (values[digest(TRANSFER)] as { amount: number }).amount = 940000;
        },
        ["content@finance#4"],
      ],
      [
        "a changed copy of another ledger's record",
        (e) => void (e.records[0].content!.cited![0].entry.timestamp = "2027-01-11T09:00:00.000Z"),
        ["content@finance#0"],
      ],
      ["a record added after the close", (e) => void e.records.push(e.records[e.records.length - 1]), ["closure@finance#10"]],
    ])("%s", async (_label, change, expected) => {
      const exported = clone(finance);
      change(exported);
      const result = await verifyLedger(exported, keys);
      expect(result.result).toBe("broken");
      expect(failed(result)).toEqual(expect.arrayContaining(expected));
    });
  });

  it("still verifies when a value is taken out: the entry commits to it either way", async () => {
    const exported = clone((await workstream()).exports()[1]);
    delete exported.records[4].content!.values![digest(TRANSFER)];
    expect((await verifyLedger(exported, keys)).result).toBe("verified");
  });

  it("catches a timestamp that runs backwards", async () => {
    const { payL } = await financeToPayroll();
    const exported = payL.export();
    const last = exported.records[exported.records.length - 1];
    const entry: Entry = {
      v: "0.2",
      ledger: "payroll",
      sequence: exported.records.length,
      parentHash: last.hash,
      timestamp: "2026-01-01T00:00:00.000Z",
      kind: "HEAD",
      actor: pay.signer.actor,
      lineage: [pay.signer.actor.id],
      body: {},
    };
    exported.records.push(await seal(entry, pay.signer));
    const result = await verifyLedger(exported, keys);
    expect(failed(result)).toEqual([`time@payroll#${entry.sequence}`]);
  });

  describe("citations inside the ledger (§3.6)", () => {
    it.each<[string, (ledger: SignedLedger, held: SignedRecord<"ACTION">, task: SignedRecord<"HANDOFF">) => Promise<unknown>, RegExp]>([
      [
        "an approval of an entry the ledger does not hold",
        (ledger) => ledger.append(omar.signer, { kind: "APPROVAL", body: { subject: "ab".repeat(32), decision: "approved" } }),
        /body\.subject does not name an earlier entry/,
      ],
      [
        "an approval of an action that was not held",
        async (ledger, _held, task) => {
          const ran = await ledger.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task });
          return ledger.append(omar.signer, { kind: "APPROVAL", body: { subject: ran.hash, decision: "approved" } });
        },
        /does not name a held ACTION/,
      ],
      [
        "a grant that is not an approval",
        (ledger, held, task) =>
          ledger.append(fin.signer, {
            kind: "ACTION",
            body: { ...held.entry.body, outcome: "executed" },
            intent: { taskRef: task.hash, grantRef: held.hash },
            lineage: held.entry.lineage,
            refs: held.entry.refs,
          }),
        /intent\.grantRef names an ACTION, not an APPROVAL/,
      ],
      [
        "a review of entries that come after it",
        (ledger, held) => ledger.append(omar.signer, { kind: "REVIEW", body: { from: 0, to: 9, toHash: held.hash, verdict: "accepted" } }),
        /which is not before the review/,
      ],
      [
        "a review whose hash is not the entry's",
        (ledger, held) => ledger.append(omar.signer, { kind: "REVIEW", body: { from: 0, to: 0, toHash: held.hash, verdict: "accepted" } }),
        /body\.toHash is not the hash of entry 0/,
      ],
      [
        "a correction of something that is not an action",
        (ledger, _held, task) =>
          ledger.action(fin.signer, {
            tool: "reforecastBudget", input: {}, before: {}, after: {}, task,
            corrects: ledger.getRecords()[0] as unknown as SignedRecord<"ACTION">,
          }),
        /body\.corrects names an ACCEPT, not an ACTION/,
      ],
      [
        "a task that is neither here nor located",
        (ledger) =>
          ledger.append(fin.signer, {
            kind: "ACTION",
            body: { tool: "reforecastBudget", input: digest({}), outcome: "executed", stateBefore: digest({}), stateAfter: digest({}) },
            intent: { taskRef: "cd".repeat(32) },
            lineage: ["hr-agent", "finance-agent"],
          }),
        /neither earlier in this ledger nor located by refs/,
      ],
    ])("%s", async (_label, write, message) => {
      const { finL, held, task } = await financeHolding();
      await write(finL, held, task);
      const result = await verifyLedger(finL.export(), keys);
      expect(result.result).toBe("broken");
      const last = finL.getRecords().length - 1;
      const finding = result.failures.find((failure) => failure.check === "citations" && failure.sequence === last);
      expect(finding?.message).toMatch(message);
    });
  });

  describe("what a hostile writer can put in a file", () => {
    const hostile = (text: string, change: (ledger: any) => void): LedgerExportV2 => {
      const ledger = JSON.parse(text);
      change(ledger);
      return ledger;
    };

    it.each([
      ["a string that is not Unicode", '{"note": "\\ud800"}'],
      ["a number too large for a double", '{"n": 1e400}'],
      ["nesting without end", `{"deep": ${"[".repeat(3000)}${"]".repeat(3000)}}`],
    ])("calls an entry that holds %s malformed, and does not throw", async (_name, ext) => {
      const { exports } = await workstream();
      const finance = hostile(JSON.stringify(exports()[1]), (ledger) => {
        ledger.records[2].entry.ext = JSON.parse(ext);
      });
      const result = await verifyLedger(finance, keys);
      expect(result.result).toBe("broken");
      expect(failed(result)).toContain("shape@finance#2");
    });

    it("fails the shape of a record whose carried values have a key that is no digest", async () => {
      const [exported] = (await workstream()).exports();
      // `__proto__` is the one a schema library is likely to step over.
      for (const key of ["__proto__", "constructor", "abc"]) {
        const text = JSON.stringify(exported).replace('"values":{', `"values":{"${key}":{"x":1},`);
        const result = await verifyLedger(JSON.parse(text), keys);
        expect(failed(result), key).toContain("shape@hr#0");
        expect(failed(result), key).not.toContain("content@hr#0");
      }
    });

    it("fails the content, and does not throw, when a shown value has no canonical form", async () => {
      const { exports } = await workstream();
      const finance = hostile(JSON.stringify(exports()[1]), (ledger) => {
        const record = ledger.records.find((one: SignedRecord) => one.content?.values !== undefined);
        const key = Object.keys(record.content.values)[0];
        record.content.values[key] = JSON.parse('["\\udc00", 1e999]');
      });
      const result = await verifyLedger(finance, keys);
      expect(new Set(failed(result).map((where) => where.split("@")[0]))).toEqual(new Set(["content"]));
    });

    it("returns, and covers nothing, for a signed review of a range it could not have seen", async () => {
      const { finL, task } = await financeAtWork();
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task });
      const rows = finL.getRecords().map(({ entry, content }) => ({ entry, content }));
      const review = (body: EntryOf<"REVIEW">["body"]): { entry: Entry } => ({
        entry: {
          v: "0.2", ledger: "finance", sequence: 0, parentHash: GENESIS_HASH, timestamp: "2027-02-01T10:00:00.000Z",
          kind: "REVIEW", actor: omar.signer.actor, lineage: [omar.signer.actor.id], body,
        },
      });
      const first = finL.getRecords()[0].hash;

      const endless = await rebuilt(
        "finance",
        [...rows, review({ from: 0, to: Number.MAX_SAFE_INTEGER, toHash: first, verdict: "accepted" })],
        [fin.signer, omar.signer]
      );
      const result = await verifyLedger(endless, keys);
      expect(failed(result)).toEqual(["citations@finance#2"]);

      const workstreamResult = await verifyWorkstream([endless], keys);
      expect(workstreamResult.unreviewed.map((row) => row.sequence)).toEqual([1]);

      // the right range and the wrong hash: it covers nothing either
      const mistaken = await rebuilt(
        "finance",
        [...rows, review({ from: 0, to: 1, toHash: first, verdict: "accepted" })],
        [fin.signer, omar.signer]
      );
      expect((await verifyWorkstream([mistaken], keys)).unreviewed.map((row) => row.sequence)).toEqual([1]);
    });
  });

  describe("keys (§7)", () => {
    it.each([
      ["no keys member", {}],
      ["a row with no key", { keys: [{ kid: "k", actor: { id: "a", type: "agent" } }] }],
      ["a row with no actor", { keys: [{ kid: "k", jwk: { kty: "OKP", crv: "Ed25519", x: "AA" } }] }],
      ["a key of another kind", { keys: [{ kid: "k", actor: { id: "a", type: "agent" }, jwk: { kty: "RSA", n: "AA", e: "AQAB" } }] }],
      ["an actor type MAP does not have", { keys: [{ kid: "k", actor: { id: "a", type: "robot" }, jwk: { kty: "OKP", crv: "Ed25519", x: "AA" } }] }],
    ])("refuses a key set with %s", async (_name, bad) => {
      const { exports } = await workstream();
      await expect(verifyLedger(exports()[1], bad as unknown as KeySet)).rejects.toThrow(/key set is malformed/);
      await expect(verifyWorkstream(exports(), bad as unknown as KeySet)).rejects.toThrow(/key set is malformed/);
    });

    it("is inconclusive, not verified, when a key is not in the key set", async () => {
      const { exports } = await workstream();
      const withoutOmar: KeySet = { keys: keys.keys.filter((row) => row.actor.id !== "omar@example.com") };
      const result = await verifyLedger(exports()[1], withoutOmar);
      expect(result.result).toBe("inconclusive");
      expect(result.failures).toEqual([]);
      // Omar signed the approval and the review
      expect(unchecked(result)).toEqual(["signature@finance#3", "signature@finance#8"]);
    });

    it("fails a signature made with the right name and the wrong key", async () => {
      const { exports } = await workstream();
      const swapped: KeySet = {
        keys: keys.keys.map((row) => (row.actor.id === "finance-agent" ? { ...row, jwk: pay.publicJwk } : row)),
      };
      const result = await verifyLedger(exports()[1], swapped);
      expect(result.result).toBe("broken");
      expect(result.failures.every((failure) => failure.check === "signature" || failure.check === "content")).toBe(true);
    });

    it("fails an entry whose key belongs to another actor", async () => {
      // the payroll agent's key, under Omar's name
      const asOmar = createSigner({ id: "omar@example.com", type: "human" }, pay.privateJwk);
      const { finL, held } = await financeHolding();
      await finL.approve(asOmar, held, "approved");
      const result = await verifyLedger(finL.export(), keys);
      expect(failed(result)).toEqual(["signature@finance#2"]);
      expect(result.failures[0].message).toMatch(/is bound to agent payroll-agent, but the entry says human omar@example\.com/);
    });

    it("refuses a key set that gives one key id two meanings", async () => {
      const { exports } = await workstream();
      const twice: KeySet = { keys: [...keys.keys, { ...fin.row, jwk: pay.publicJwk }] };
      await expect(verifyLedger(exports()[1], twice)).rejects.toThrow(/two different rows/);
    });
  });

  it("cannot tell that the tail was dropped, and says the ledger is not closed (§14.2)", async () => {
    const exported = clone((await workstream()).exports()[1]);
    exported.records.splice(6);
    const result = await verifyLedger(exported, keys);
    expect(result).toMatchObject({ result: "verified", closed: false, records: 6 });
  });
});

/** Finance hands payroll one task; payroll takes it up, does it and hands it back. */
async function financeToPayroll() {
  const clock = clockFrom("2027-02-01T09:00:00.000Z");
  const finL = new SignedLedger("finance", clock);
  const payL = new SignedLedger("payroll", clock);
  const task = await finL.handoff(fin.signer, {
    to: { id: "payroll-agent" },
    task: { costCentre: "CC-SUPPORT" },
    scope: ["updatePayrollRecord"],
  });
  await payL.accept(pay.signer, { record: task, head: finL.newest });
  const change = await payL.action(pay.signer, {
    tool: "updatePayrollRecord", input: { employee: "E-2291" }, output: { ok: true },
    before: { costCentre: "CC-SALES" }, after: { costCentre: "CC-SUPPORT" }, task,
  });
  const done = await payL.return(pay.signer, task, { status: "completed" });
  await finL.acceptResult(fin.signer, { record: done, head: payL.newest }, task);
  return { clock, finL, payL, task, change, done, exports: (): LedgerExportV2[] => [finL.export(), payL.export()] };
}

// ─── a workstream ───────────────────────────────────────────────────────────

describe("v0.2 verifying a workstream (§9)", () => {
  it("verifies the clean workstream and says what it found", async () => {
    const { exports, root, toFin, toPay, payChange } = await workstream();
    const result = await verifyWorkstream(exports(), keys);

    expect(result.result).toBe("verified");
    expect(result.failures).toEqual([]);
    expect(result.unchecked).toEqual([]);
    expect(result.ledgers.map((ledger) => [ledger.ledger, ledger.result, ledger.closed])).toEqual([
      ["hr", "verified", true],
      ["finance", "verified", true],
      ["payroll", "verified", true],
    ]);
    // where the authority starts
    expect(result.roots).toEqual([
      { ledger: "hr", sequence: 0, hash: root.hash, signer: "dana@example.com", to: "hr-agent" },
    ]);
    expect(result.handoffs.map((handoff) => [handoff.hash, handoff.from, handoff.to, handoff.state])).toEqual([
      [root.hash, "dana@example.com", "hr-agent", "closed"],
      [toFin.hash, "hr-agent", "finance-agent", "closed"],
      [toPay.hash, "finance-agent", "payroll-agent", "closed"],
    ]);
    // nobody reviewed payroll's ledger, and the result says so without failing
    expect(result.unreviewed).toEqual([
      { ledger: "payroll", sequence: 1, hash: payChange.hash, tool: "updatePayrollRecord" },
    ]);
    expect(result.notSupplied).toEqual([]);
    expect(result.signers.map((signer) => [signer.id, signer.type, signer.trusted])).toEqual([
      ["dana@example.com", "human", true],
      ["hr-agent", "agent", true],
      ["finance-agent", "agent", true],
      ["omar@example.com", "human", true],
      ["payroll-agent", "agent", true],
    ]);
  });

  it("finds no action under no task in the clean workstream", async () => {
    expect((await verifyWorkstream((await workstream()).exports(), keys)).untasked).toEqual([]);
  });

  it("gives the same answer whatever order the ledgers come in", async () => {
    const [a, b, c] = (await workstream()).exports();
    for (const order of [[c, b, a], [b, a, c], [c, a, b]]) {
      expect((await verifyWorkstream(order, keys)).result).toBe("verified");
    }
  });

  it("reports one finding for a ledger, a record and a check, however much is wrong there", async () => {
    const { finL, task, exports } = await financeAtWork();
    // outside the scope, and passed on with more than it was handed: two scope faults, in two records
    await finL.action(fin.signer, { tool: "updatePayrollRecord", input: {}, before: {}, after: {}, task });
    await finL.handoff(fin.signer, {
      to: { id: "payroll-agent" }, task: {}, scope: ["postBudgetTransfer", "deleteLedger"], under: task,
    });
    const result = await verifyWorkstream(exports(), keys);
    expect(failed(result)).toEqual(["scope@finance#1", "scope@finance#2"]);
    // the handoff widens the scope and drops an approval: one finding, both said
    expect(result.failures[1].message).toMatch(/which it was not handed; .*without the approval it came with/);
    expect(new Set(failed(result)).size).toBe(result.failures.length);
  });

  it("refuses two ledgers with one id", async () => {
    const [a, b, c] = (await workstream()).exports();
    const result = await verifyWorkstream([a, b, c, b], keys);
    expect(failed(result)).toContain("ledger@finance#-");
  });

  describe("a forged handoff", () => {
    it("signed with the forger's own key under another name", async () => {
      const { hrL, finL } = await workstream();
      const asFinance = createSigner({ id: "finance-agent", type: "agent" }, pay.privateJwk);
      const forged = await new SignedLedger("finance", clockFrom("2027-01-12T09:00:00.000Z")).handoff(asFinance, {
        to: { id: "payroll-agent" },
        task: { costCentre: "any" },
        scope: ["updatePayrollRecord", "postBudgetTransfer"],
      });
      const rogue = new SignedLedger("payroll", clockFrom("2027-01-12T09:00:10.000Z"));
      await rogue.accept(pay.signer, { record: forged });
      await rogue.action(pay.signer, { ...post(forged), reversal: undefined });

      const result = await verifyWorkstream([hrL.export(), finL.export(), rogue.export()], keys);
      expect(result.result).toBe("broken");
      // the copy it carries is not finance's, and finance's ledger does not hold the entry
      expect(failed(result)).toEqual(expect.arrayContaining(["content@payroll#0", "cited-entry@payroll#0", "cited-entry@payroll#1"]));
      expect(result.ledgers.map((ledger) => ledger.result)).toEqual(["verified", "verified", "broken"]);
    });

    it("cited and never shown", async () => {
      const { hrL, finL } = await workstream();
      const rogue = new SignedLedger("payroll-side", clockFrom("2027-01-12T09:00:00.000Z"));
      const invented = "ee".repeat(32);
      await rogue.append(pay.signer, {
        kind: "ACTION",
        body: { tool: "postBudgetTransfer", input: digest(TRANSFER), outcome: "executed", stateBefore: digest({}), stateAfter: digest({}) },
        intent: { taskRef: invented },
        lineage: ["finance-agent", "payroll-agent"],
        refs: [{ ledger: "finance", entryHash: invented }],
      });

      const withFinance = await verifyWorkstream([hrL.export(), finL.export(), rogue.export()], keys);
      expect(failed(withFinance)).toEqual(["cited-entry@payroll-side#0"]);
      expect(withFinance.failures[0].message).toMatch(/which ledger finance does not hold and nobody can produce/);

      // Without finance's ledger nobody can say, and the verifier does not guess.
      const alone = await verifyWorkstream([rogue.export()], keys);
      expect(alone.result).toBe("inconclusive");
      expect(alone.notSupplied).toEqual(["finance"]);
      expect(unchecked(alone).sort()).toEqual(["cited-entry@finance#-", "cited-entry@payroll-side#0", "scope@payroll-side#-"]);
    });
  });

  describe("a denied handoff", () => {
    it("shows as a break in the ledger of the one who denies it", async () => {
      const { exports, toFin } = await workstream();
      const [hrExport, finExport, payExport] = exports();
      // HR presents a ledger that stops before it handed anything to finance.
      const denied = clone(hrExport);
      denied.records.splice(denied.records.findIndex((record) => record.hash === toFin.hash));

      expect((await verifyLedger(denied, keys)).result).toBe("verified");

      const result = await verifyWorkstream([denied, finExport, payExport], keys);
      expect(result.result).toBe("broken");
      // the finding sits where HR's ledger should hold the handoff: one past its end
      expect(denied.records).toHaveLength(3);
      expect(failed(result)).toEqual(["cited-entry@hr#3"]);
      expect(result.failures[0].message).toMatch(/does not hold entry .*, which hr-agent signed as record 3 of this ledger and ledger finance carries/);
      expect(result.ledgers.map((ledger) => [ledger.ledger, ledger.result])).toEqual([
        ["hr", "broken"],
        ["finance", "verified"],
        ["payroll", "verified"],
      ]);
    });

    it("shows when the history was rewritten instead of cut", async () => {
      const { exports, hrL, toFin } = await workstream();
      const [, finExport, payExport] = exports();
      // HR rebuilds its ledger without the handoff to finance, and signs it all again.
      const rows = hrL
        .getRecords()
        .slice(0, 3)
        .map((record) => ({ entry: record.entry, content: record.content }));
      const rewritten = await rebuilt("hr", rows, [dana.signer, hr.signer]);
      expect(rewritten.records.some((record) => record.hash === toFin.hash)).toBe(false);

      const result = await verifyWorkstream([rewritten, finExport, payExport], keys);
      expect(failed(result)).toEqual(["cited-entry@hr#3"]);
    });
  });

  describe("a backdated review", () => {
    it("appended with an early date runs backwards", async () => {
      const { payL, exports } = await financeToPayroll();
      const [finExport] = exports();
      const records = payL.getRecords();
      const last = records[records.length - 1];
      const review = await seal(
        {
          v: "0.2", ledger: "payroll", sequence: records.length, parentHash: last.hash,
          timestamp: "2027-01-01T00:00:00.000Z", kind: "REVIEW", actor: omar.signer.actor,
          lineage: [omar.signer.actor.id],
          body: { from: 0, to: last.entry.sequence, toHash: last.hash, verdict: "accepted" },
        },
        omar.signer
      );
      const result = await verifyWorkstream([finExport, { ...payL.export(), records: [...records, review] }], keys);
      expect(failed(result)).toEqual(["time@payroll#3"]);
    });

    it("slipped in before the result was handed back contradicts the copy finance holds", async () => {
      const { payL, exports, done } = await financeToPayroll();
      const [finExport] = exports();
      const [accept, change, answer] = payL.getRecords();
      // Payroll and a reviewer rebuild the ledger so that the review appears
      // to come before the result went back, and sign everything again.
      const review: Entry = {
        v: "0.2", ledger: "payroll", sequence: 2, parentHash: change.hash,
        timestamp: change.entry.timestamp, kind: "REVIEW", actor: omar.signer.actor,
        lineage: [omar.signer.actor.id],
        body: { from: 0, to: 1, toHash: change.hash, verdict: "accepted" },
      };
      const rewritten = await rebuilt(
        "payroll",
        [accept, change, { entry: review }, answer].map((row) => ({ entry: row.entry, content: (row as SignedRecord).content })),
        [pay.signer, omar.signer]
      );

      // On its own the rewritten ledger is flawless, and the action is reviewed.
      expect((await verifyLedger(rewritten, keys)).result).toBe("verified");
      const alone = await verifyWorkstream([rewritten], keys);
      expect(alone.unreviewed).toEqual([]);

      // Finance took delivery of the result that existed, and still holds it.
      const result = await verifyWorkstream([finExport, rewritten], keys);
      expect(result.result).toBe("broken");
      expect(failed(result)).toEqual(["cited-entry@payroll#2"]);
      expect(result.failures[0].message).toContain(done.hash.slice(0, 12));
    });
  });

  describe("handoffs are committed on both sides (§9.1)", () => {
    it("tracks a handoff from offered to closed", async () => {
      const clock = clockFrom("2027-02-01T09:00:00.000Z");
      const finL = new SignedLedger("finance", clock);
      const payL = new SignedLedger("payroll", clock);
      const state = async (): Promise<string> =>
        (await verifyWorkstream([finL.export(), payL.export()], keys)).handoffs[0].state;

      const task = await finL.handoff(fin.signer, { to: { id: "payroll-agent" }, task: {}, scope: ["updatePayrollRecord"] });
      expect(await state()).toBe("offered");
      await payL.accept(pay.signer, { record: task, head: finL.newest });
      expect(await state()).toBe("accepted");
      const done = await payL.return(pay.signer, task, { status: "completed" });
      expect(await state()).toBe("returned");
      await finL.acceptResult(fin.signer, { record: done, head: payL.newest }, task);
      expect(await state()).toBe("closed");
    });

    it("lets a recipient decline without taking the task up", async () => {
      const clock = clockFrom("2027-02-01T09:00:00.000Z");
      const finL = new SignedLedger("finance", clock);
      const payL = new SignedLedger("payroll", clock);
      const task = await finL.handoff(fin.signer, { to: { id: "payroll-agent" }, task: {}, scope: ["updatePayrollRecord"] });
      await payL.return(pay.signer, task, { status: "declined" });
      const result = await verifyWorkstream([finL.export(), payL.export()], keys);
      expect(result.result).toBe("verified");
      expect(result.handoffs[0].state).toBe("declined");
    });

    it.each<[string, (w: Awaited<ReturnType<typeof financeToPayroll>>) => Promise<LedgerExportV2[]>, string, RegExp]>([
      [
        "work under a handoff that was never taken up",
        async ({ finL, task, clock }) => {
          const other = new SignedLedger("payroll", clock);
          await other.action(pay.signer, { tool: "updatePayrollRecord", input: {}, before: {}, after: {}, task });
          return [finL.export(), other.export()];
        },
        "handoff@payroll#0",
        /has not accepted/,
      ],
      [
        "work after the task was handed back",
        async ({ finL, payL, task }) => {
          await payL.action(pay.signer, { tool: "updatePayrollRecord", input: {}, before: {}, after: {}, task });
          return [finL.export(), payL.export()];
        },
        "handoff@payroll#3",
        /already returned/,
      ],
      [
        "a task taken up twice",
        async ({ finL, payL, task }) => {
          await payL.accept(pay.signer, { record: task });
          return [finL.export(), payL.export()];
        },
        "handoff@payroll#3",
        /already accepted/,
      ],
      [
        "a task taken up in a second ledger",
        async ({ finL, payL, task, clock }) => {
          const second = new SignedLedger("payroll-2", clock);
          await second.accept(pay.signer, { record: task });
          return [finL.export(), payL.export(), second.export()];
        },
        "handoff@payroll-2#0",
        /also accepted in ledger payroll$/,
      ],
      [
        "a task handed back twice",
        async ({ finL, payL, task }) => {
          await payL.return(pay.signer, task, { status: "failed" });
          return [finL.export(), payL.export()];
        },
        "handoff@payroll#3",
        /already returned/,
      ],
      [
        "a result with no acceptance before it",
        async ({ finL, task, clock }) => {
          const other = new SignedLedger("payroll", clock);
          await other.return(pay.signer, task, { status: "completed" });
          return [finL.export(), other.export()];
        },
        "handoff@payroll#0",
        /never accepted/,
      ],
      [
        "a task declined after it was taken up",
        async ({ finL, task, clock }) => {
          const other = new SignedLedger("payroll", clock);
          await other.accept(pay.signer, { record: task });
          await other.return(pay.signer, task, { status: "declined" });
          return [finL.export(), other.export()];
        },
        "handoff@payroll#1",
        /declines a handoff it accepted/,
      ],
      [
        "a task taken up by someone it was not addressed to",
        async ({ finL, task, clock }) => {
          const other = new SignedLedger("hr", clock);
          await other.accept(hr.signer, { record: task });
          return [finL.export(), other.export()];
        },
        "handoff@hr#0",
        /addressed to payroll-agent/,
      ],
      [
        "a result taken by someone who did not hand the task out",
        async ({ finL, payL, done, task, clock }) => {
          const other = new SignedLedger("hr", clock);
          await other.acceptResult(hr.signer, { record: done }, { ...task, entry: { ...task.entry, lineage: ["hr-agent"] } });
          return [finL.export(), payL.export(), other.export()];
        },
        "handoff@hr#0",
        /did not make in this ledger/,
      ],
    ])("refuses %s", async (_label, write, where, message) => {
      const result = await verifyWorkstream(await write(await financeToPayroll()), keys);
      expect(result.result).toBe("broken");
      const finding = result.failures.find((failure) => at(failure) === where);
      expect(finding, failed(result).join(", ")).toBeDefined();
      expect(finding!.message).toMatch(message);
    });

    it("refuses a task taken up in two ledgers in both of them, whichever is supplied first", async () => {
      const { finL, payL, task, clock } = await financeToPayroll();
      const second = new SignedLedger("payroll-2", clock);
      await second.accept(pay.signer, { record: task });
      for (const order of [[finL, payL, second], [second, payL, finL], [payL, second, finL]]) {
        const result = await verifyWorkstream(order.map((ledger) => ledger.export()), keys);
        expect(failed(result).sort()).toEqual(["handoff@payroll#0", "handoff@payroll-2#0"]);
      }
    });

    it("refuses a task that is declined and then taken up", async () => {
      const clock = clockFrom("2027-02-01T09:00:00.000Z");
      const finL = new SignedLedger("finance", clock);
      const payL = new SignedLedger("payroll", clock);
      const task = await finL.handoff(fin.signer, { to: { id: "payroll-agent" }, task: {}, scope: ["updatePayrollRecord"] });
      await payL.return(pay.signer, task, { status: "declined" });
      await payL.accept(pay.signer, { record: task });
      const result = await verifyWorkstream([finL.export(), payL.export()], keys);
      expect(failed(result)).toEqual(["handoff@payroll#1"]);
      expect(result.failures[0].message).toMatch(/already handed back/);
    });

    it("refuses a task taken up in one ledger and declined in another, in both", async () => {
      const { finL, payL, task, clock } = await financeToPayroll();
      const second = new SignedLedger("payroll-2", clock);
      await second.return(pay.signer, task, { status: "declined" });
      for (const order of [[finL, payL, second], [second, finL, payL]]) {
        const result = await verifyWorkstream(order.map((ledger) => ledger.export()), keys);
        expect(failed(result).sort()).toEqual(["handoff@payroll#0", "handoff@payroll-2#0"]);
        const message = (where: string): string => result.failures.find((failure) => at(failure) === where)!.message;
        expect(message("handoff@payroll#0")).toMatch(/declined in ledger payroll-2/);
        expect(message("handoff@payroll-2#0")).toMatch(/accepted in ledger payroll/);
      }
    });

    it("lets a task be declined in two ledgers: neither took it up", async () => {
      const clock = clockFrom("2027-02-01T09:00:00.000Z");
      const finL = new SignedLedger("finance", clock);
      const task = await finL.handoff(fin.signer, { to: { id: "payroll-agent" }, task: {}, scope: ["updatePayrollRecord"] });
      const one = new SignedLedger("payroll", clock);
      const two = new SignedLedger("payroll-2", clock);
      await one.return(pay.signer, task, { status: "declined" });
      await two.return(pay.signer, task, { status: "declined" });
      const result = await verifyWorkstream([finL.export(), one.export(), two.export()], keys);
      expect(result.result).toBe("verified");
      expect(result.handoffs[0].state).toBe("declined");
    });

    it("refuses a handoff addressed to one key and taken up with another", async () => {
      const clock = clockFrom("2027-02-01T09:00:00.000Z");
      const finL = new SignedLedger("finance", clock);
      const payL = new SignedLedger("payroll", clock);
      const task = await finL.handoff(fin.signer, {
        to: { id: "payroll-agent", kid: "a-key-payroll-no-longer-uses" },
        task: {},
        scope: ["updatePayrollRecord"],
      });
      await payL.accept(pay.signer, { record: task });
      const result = await verifyWorkstream([finL.export(), payL.export()], keys);
      expect(failed(result)).toEqual(["handoff@payroll#0"]);
    });

    it("refuses work dated after the handoff expired, and still lets it be handed back", async () => {
      const { finL, task, exports } = await financeAtWork({ expires: "2027-02-01T09:00:03.000Z" });
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task }); // 09:00:02
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task }); // 09:00:03
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task }); // 09:00:04
      await finL.return(fin.signer, task, { status: "failed" });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["handoff@finance#3"]);
      expect(result.failures[0].message).toMatch(/after the handoff expired at 2027-02-01T09:00:03\.000Z/);
    });
  });

  describe("lineage only extends; scope only narrows (§9.3)", () => {
    it("refuses a tool outside the scope", async () => {
      const { finL, task, exports } = await financeAtWork();
      await finL.action(fin.signer, { tool: "updatePayrollRecord", input: {}, before: {}, after: {}, task });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["scope@finance#1"]);
      expect(result.failures[0].message).toMatch(/"updatePayrollRecord" is outside the scope/);
    });

    it.each<[string, Partial<Parameters<SignedLedger["handoff"]>[1]>, Partial<Parameters<SignedLedger["handoff"]>[1]>, RegExp]>([
      ["more than it was handed", {}, { scope: ["reforecastBudget", "deleteLedger"] }, /passes on "deleteLedger", which it was not handed/],
      ["a tool without the approval it came with", {}, { scope: ["postBudgetTransfer"] }, /without the approval it came with/],
      ["a task with no expiry when its own has one", { expires: "2027-02-02T00:00:00.000Z" }, { scope: ["reforecastBudget"] }, /for longer than it was handed it/],
      ["a task for longer than its own", { expires: "2027-02-02T00:00:00.000Z" }, { scope: ["reforecastBudget"], expires: "2027-02-03T00:00:00.000Z" }, /for longer than it was handed it/],
    ])("refuses passing on %s", async (_label, handed, passedOn, message) => {
      const { finL, task, exports } = await financeAtWork(handed);
      await finL.handoff(fin.signer, { to: { id: "payroll-agent" }, task: {}, scope: [], ...passedOn, under: task });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["scope@finance#1"]);
      expect(result.failures[0].message).toMatch(message);
    });

    it("lets a task be passed on with less, for no longer", async () => {
      const { finL, task, exports } = await financeAtWork({ expires: "2027-02-02T00:00:00.000Z" });
      await finL.handoff(fin.signer, {
        to: { id: "payroll-agent" }, task: {}, scope: ["postBudgetTransfer"], approval: ["postBudgetTransfer"],
        expires: "2027-02-01T18:00:00.000Z", under: task,
      });
      expect((await verifyWorkstream(exports(), keys)).result).toBe("verified");
    });

    it("refuses a lineage that is not the handoff's plus the actor", async () => {
      const { finL, task, exports } = await financeAtWork();
      await finL.append(fin.signer, {
        kind: "ACTION",
        body: { tool: "reforecastBudget", input: digest({}), outcome: "executed", stateBefore: digest({}), stateAfter: digest({}) },
        intent: { taskRef: task.hash },
        lineage: ["dana@example.com", "finance-agent"],
        refs: [{ ledger: "hr", entryHash: task.hash }],
      });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["lineage@finance#1"]);
    });

    it("refuses an entry under no task that claims a lineage", async () => {
      const ledger = new SignedLedger("finance", clockFrom("2027-02-01T09:00:00.000Z"));
      await ledger.append(fin.signer, { kind: "HEAD", body: {}, lineage: ["dana@example.com", "finance-agent"] });
      const result = await verifyWorkstream([ledger.export()], keys);
      expect(failed(result)).toEqual(["lineage@finance#0"]);
    });
  });

  describe("a human decision is a signed entry (§9.4)", () => {
    it("refuses an escalated action that names no approval", async () => {
      const { finL, task, exports } = await financeHolding();
      await finL.action(fin.signer, post(task));
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["approval@finance#2"]);
      expect(result.failures[0].message).toMatch(/needs a human approval and names none/);
    });

    it("needs approval for a tool on the handoff's list, whatever the action says about itself", async () => {
      const { finL, task, exports } = await financeAtWork();
      await finL.action(fin.signer, { ...post(task), reversal: { strategy: "COMPENSATE" } });
      expect(failed(await verifyWorkstream(exports(), keys))).toEqual(["approval@finance#1"]);
    });

    it("refuses an action that ran on a rejection", async () => {
      const { finL, task, held, exports } = await financeHolding();
      const no = await finL.approve(omar.signer, held, "rejected", "over the envelope");
      await finL.action(fin.signer, post(task, no));
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["approval@finance#3"]);
      expect(result.failures[0].message).toMatch(/ran on an approval that was rejected/);
    });

    it("refuses an approval spent twice", async () => {
      const { finL, task, held, exports } = await financeHolding();
      const yes = await finL.approve(omar.signer, held, "approved");
      await finL.action(fin.signer, post(task, yes));
      await finL.action(fin.signer, post(task, yes));
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["approval@finance#4"]);
      expect(result.failures[0].message).toMatch(/already been used/);
    });

    it("refuses an approval given for another amount", async () => {
      const { finL, task, held, exports } = await financeHolding();
      const yes = await finL.approve(omar.signer, held, "approved");
      await finL.action(fin.signer, post(task, yes, { ...TRANSFER, amount: 940000 }));
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["approval@finance#3"]);
      expect(result.failures[0].message).toMatch(/given for a different action/);
    });

    it("counts an approval for nothing until someone vouches for its key", async () => {
      const { finL, task, held, exports } = await financeHolding();
      const stranger = await party("someone@example.com", "human");
      const yes = await finL.approve(stranger.signer, held, "approved");
      await finL.action(fin.signer, post(task, yes));
      const result = await verifyWorkstream(exports(), keys);
      expect(result.result).toBe("inconclusive");
      expect(unchecked(result)).toEqual(["signature@finance#2", "approval@finance#3"]);
    });

    it("lists what no review covers, and counts only reviews it can check", async () => {
      const { finL, task, exports } = await financeAtWork();
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task });
      expect((await verifyWorkstream(exports(), keys)).unreviewed.map((row) => row.sequence)).toEqual([1]);

      const stranger = await party("someone@example.com", "human");
      await finL.review(stranger.signer, { from: 0, to: 1, verdict: "accepted" });
      const unvouched = await verifyWorkstream(exports(), keys);
      expect(unvouched.result).toBe("inconclusive");
      expect(unvouched.unreviewed.map((row) => row.sequence)).toEqual([1]);

      await finL.review(omar.signer, { from: 0, to: 1, verdict: "accepted" });
      expect((await verifyWorkstream(exports(), keys)).unreviewed).toEqual([]);
    });
  });

  describe("what ran on nobody's say-so (§9.3, §9.4)", () => {
    it("counts overlapping and nested reviews once, and leaves the gaps", async () => {
      const ledger = new SignedLedger("finance", clockFrom("2027-02-01T09:00:00.000Z"));
      for (let n = 0; n < 6; n++) {
        await ledger.action(fin.signer, { tool: "reforecastBudget", input: { n }, before: { n }, after: { n: n + 1 } });
      }
      // records 0–5 are actions; the reviews below are records 6–9
      await ledger.review(omar.signer, { from: 0, to: 1, verdict: "accepted" });
      await ledger.review(omar.signer, { from: 1, to: 1, verdict: "accepted" });
      await ledger.review(dana.signer, { from: 0, to: 0, verdict: "disputed" });
      await ledger.review(omar.signer, { from: 4, to: 5, verdict: "accepted" });
      const result = await verifyWorkstream([ledger.export()], keys);
      expect(result.result).toBe("verified");
      expect(result.unreviewed.map((action) => action.sequence)).toEqual([2, 3]);
    });

    it("takes hundreds of reviews that each cover the whole ledger before them", async () => {
      // 600 reviews, each of everything so far: 180,000 record-reviews if they were counted one by one.
      const ledger = new SignedLedger("finance", clockFrom("2027-02-01T09:00:00.000Z"));
      await ledger.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {} });
      for (let n = 1; n <= 600; n++) await ledger.review(omar.signer, { from: 0, to: n - 1, verdict: "accepted" });
      const result = await verifyWorkstream([ledger.export()], keys);
      expect(result.result).toBe("verified");
      expect(result.unreviewed).toEqual([]);
    });

    it("lists the actions that ran under no task, with who signed them", async () => {
      const { finL, task, exports } = await financeAtWork();
      await finL.action(fin.signer, { tool: "reforecastBudget", input: {}, before: {}, after: {}, task }); // 1: under the task
      await finL.action(fin.signer, { tool: "wireTransfer", input: {}, before: {}, after: {} }); // 2: under none
      await finL.action(fin.signer, { tool: "wireTransfer", input: {}, before: {}, outcome: "held" }); // 3: held, so it did not run
      const result = await verifyWorkstream(exports(), keys);
      // Not a failure: no rule was broken. It is what the reader has to see,
      // because "wireTransfer" is in no scope anyone handed this agent.
      expect(result.result).toBe("verified");
      expect(result.untasked.map(({ ledger, sequence, tool, signer }) => ({ ledger, sequence, tool, signer }))).toEqual([
        { ledger: "finance", sequence: 2, tool: "wireTransfer", signer: "finance-agent" },
      ]);
    });
  });

  describe("a ledger changed after someone else saw it (§9.2, §14.2)", () => {
    it("is the break of the ledger that changed, when the witness kept the record", async () => {
      const [hrExport, finExport, payExport] = (await workstream()).exports();
      // Finance took delivery when payroll's ledger was closed. Payroll reopens it.
      const reopened = clone(payExport);
      reopened.records.pop();
      expect((await verifyLedger(reopened, keys)).result).toBe("verified");

      const result = await verifyWorkstream([hrExport, finExport, reopened], keys);
      expect(failed(result)).toEqual(["cited-entry@payroll#3"]);
      expect(result.failures[0].message).toMatch(/does not hold entry .*, which payroll-agent signed as record 3 of this ledger and ledger finance carries/);
      expect(result.ledgers.map((ledger) => [ledger.ledger, ledger.result])).toEqual([
        ["hr", "verified"],
        ["finance", "verified"],
        ["payroll", "broken"],
      ]);
    });

    it("holds for a record that was only witnessed, not cited", async () => {
      const { finL, payL, exports } = await financeToPayroll();
      const extra = await payL.action(pay.signer, { tool: "noop", input: {}, before: {}, after: {} });
      await finL.checkpoint(fin.signer, [{ record: extra }]);
      expect((await verifyWorkstream(exports(), keys)).result).toBe("verified");

      const [finExport, payExport] = exports();
      payExport.records.pop();
      const result = await verifyWorkstream([finExport, payExport], keys);
      expect(failed(result)).toEqual(["cited-entry@payroll#3"]);
    });

    it("is the break of the one who records a head and cannot show it", async () => {
      const { finL, payL, done, exports } = await financeToPayroll();
      await finL.append(fin.signer, {
        kind: "HEAD",
        body: {},
        refs: [{ ledger: "payroll", entryHash: done.hash, head: "ff".repeat(32) }],
      });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["cited-entry@finance#2"]);
      expect(result.failures[0].message).toMatch(/records as a head of ledger payroll ffffffffffff…, which ledger payroll does not hold and nobody can produce/);
      expect(payL.getRecords()).toHaveLength(3);
    });

    it("refuses a head that comes before the entry it is recorded with", async () => {
      const { finL, payL, done, exports } = await financeToPayroll();
      const first = payL.getRecords()[0];
      await expect(finL.checkpoint(fin.signer, [{ record: done, head: first }])).rejects.toThrow(/at or after the record cited/);

      await finL.append(fin.signer, {
        kind: "HEAD",
        body: {},
        refs: [{ ledger: "payroll", entryHash: done.hash, head: first.hash }],
      });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["cited-entry@finance#2"]);
      expect(result.failures[0].message).toMatch(/comes before/);
    });
  });

  describe("what the verifier was not given (§9.2, §11)", () => {
    it("is inconclusive when a cited ledger is missing, and still runs every rule it can", async () => {
      const [, finExport, payExport] = (await workstream()).exports();
      const result = await verifyWorkstream([finExport, payExport], keys);
      expect(result.result).toBe("inconclusive");
      expect(result.failures).toEqual([]);
      expect(result.notSupplied).toEqual(["hr"]);
      expect(unchecked(result)).toEqual(["cited-entry@hr#-"]);
      // the handoff from HR travelled with finance's acceptance, so scope was still checked
      expect(result.ledgers.map((ledger) => ledger.result)).toEqual(["verified", "verified"]);
    });

    it("refuses a citation that places an entry in one ledger while the copy it carries belongs to another", async () => {
      const { task } = await financeAtWork();
      const write = async (placedIn: string): Promise<LedgerExportV2> => {
        const finL = new SignedLedger("finance", clockFrom("2027-02-01T10:00:00.000Z"));
        await finL.append(fin.signer, {
          kind: "ACCEPT",
          body: { accepts: task.hash, as: "task" },
          intent: { taskRef: task.hash },
          lineage: [...task.entry.lineage, "finance-agent"],
          refs: [{ ledger: placedIn, entryHash: task.hash }],
          content: { cited: [{ entry: task.entry, hash: task.hash, sig: task.sig }] },
        });
        return finL.export();
      };
      // HR's ledger is not supplied either time. Placed where the signed copy says it lives, the handoff is only unchecked.
      const honest = await verifyWorkstream([await write("hr")], keys);
      expect(honest).toMatchObject({ result: "inconclusive", failures: [], notSupplied: ["hr"] });
      const moved = await verifyWorkstream([await write("somewhere-else")], keys);
      expect(failed(moved)).toEqual(["cited-entry@finance#0"]);
      expect(moved.failures[0].message).toMatch(/belongs to ledger hr/);
    });

    it("checks scope against a handoff it only has a copy of", async () => {
      const { finL, task } = await financeAtWork();
      await finL.action(fin.signer, { tool: "updatePayrollRecord", input: {}, before: {}, after: {}, task });
      const result = await verifyWorkstream([finL.export()], keys);
      expect(failed(result)).toEqual(["scope@finance#1"]);
    });

    it("is inconclusive with no keys at all, and names every signature it could not check", async () => {
      const exports = (await workstream()).exports();
      const result = await verifyWorkstream(exports, { keys: [] });
      expect(result.result).toBe("inconclusive");
      expect(result.failures).toEqual([]);
      const total = exports.reduce((n, exported) => n + exported.records.length, 0);
      expect(result.unchecked.filter((finding) => finding.check === "signature")).toHaveLength(total);
      expect(result.signers.every((signer) => !signer.trusted)).toBe(true);
    });
  });

  describe("a record moved somewhere else", () => {
    it("does not verify in another ledger", async () => {
      const { exports } = await workstream();
      const [hrExport, finExport] = exports();
      const moved = clone(finExport);
      moved.records.splice(1, 0, clone(hrExport.records[2]));
      const result = await verifyLedger(moved, keys);
      expect(failed(result)).toEqual(expect.arrayContaining(["ledger@finance#1", "sequence@finance#1", "chain@finance#1"]));
    });
  });

  describe("rollback (§4.7)", () => {
    it("records what was reversed and what could not be", async () => {
      const { finL, task, exports } = await financeAtWork();
      const first = await finL.action(fin.signer, {
        tool: "reforecastBudget", input: { n: 1 }, before: { v: 0 }, after: { v: 1 },
        reversal: { strategy: "RESTORE", captured: { v: 0 } }, task,
      });
      const second = await finL.action(fin.signer, {
        tool: "reforecastBudget", input: { n: 2 }, before: { v: 1 }, after: { v: 2 },
        reversal: { strategy: "COMPENSATE" }, task,
      });
      const rollback = await finL.rollback(fin.signer, {
        target: first,
        reversed: [{ entry: second, strategy: "COMPENSATE", result: { undone: true } }],
        failed: { entry: first, reason: "the forecast service is down" },
        after: { v: 1 },
        task,
      });
      expect(rollback.entry.body.reversed).toEqual([
        { entry: second.hash, strategy: "COMPENSATE", result: digest({ undone: true }) },
      ]);
      expect(rollback.entry.body.failed).toEqual({ entry: first.hash, reason: "the forecast service is down" });
      // nothing earlier was rewritten to say so
      expect(finL.getRecords()[1]).toEqual(first);
      expect((await verifyWorkstream(exports(), keys)).result).toBe("verified");
    });

    it("refuses a rollback of something that is not an action", async () => {
      const { finL, task, exports } = await financeAtWork();
      const accept = finL.getRecords()[0] as unknown as SignedRecord<"ACTION">;
      await finL.rollback(fin.signer, { target: accept, reversed: [{ entry: accept, strategy: "RESTORE" }], after: {}, task });
      const result = await verifyWorkstream(exports(), keys);
      expect(failed(result)).toEqual(["citations@finance#1"]);
    });
  });
});
