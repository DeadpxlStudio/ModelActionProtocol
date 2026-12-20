// =============================================================================
// MAP v0.2 (draft) — signed records across ledgers
//
//   import { SignedLedger, verifyWorkstream } from "@model-action-protocol/core/v2";
//
// The specification is spec/SPEC-v0.2-draft.md. It is a draft: the format
// can still change, and a v0.2 ledger written today may not verify under the
// final text. v0.1 (the package's main entry point) is unaffected.
// =============================================================================

export { SignedLedger } from "./ledger.js";
export type { ActionInput, Source, Task } from "./ledger.js";

export {
  MAP_V2_VERSION,
  GENESIS_HASH,
  MAX_DEPTH,
  ActorSchema,
  IntentSchema,
  RefSchema,
  EntrySchema,
  RecordSchema,
  KeySetSchema,
  recordProblems,
  shapeProblems,
  canonical,
  uncanonical,
  digest,
  createSigner,
  keySetRow,
  seal,
  timestampNow,
} from "./record.js";
export type {
  Actor,
  Content,
  Entry,
  EntryOf,
  Intent,
  KeySet,
  KeySetRow,
  Kind,
  LedgerExportV2,
  Ref,
  SignedRecord,
  Signer,
} from "./record.js";

export {
  base64url,
  fromBase64url,
  generateKeyPair,
  keyPairFromSeed,
  keyProblem,
  thumbprint,
  signDetached,
  verifyDetached,
} from "./sign.js";
export type { PrivateJwk, PublicJwk, SignatureCheck } from "./sign.js";

export { MAX_TEXT_DEPTH, readJson } from "./read.js";

export { verifyLedger, verifyWorkstream } from "./verify.js";
export type { Check, Finding, HandoffState, LedgerResult, Verdict, WorkstreamResult } from "./verify.js";
