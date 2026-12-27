// =============================================================================
// MAP v0.2 — signatures (spec/SPEC-v0.2-draft.md §6, §7)
//
// An entry is signed with Ed25519, carried as a JSON Web Signature in the
// compact serialization with detached content (RFC 7515, Appendix F):
//
//   BASE64URL(header) || ".." || BASE64URL(signature)
//
// The payload is not in the string. It is the canonical JSON of the entry,
// which the verifier rebuilds from the entry itself.
//
// Web Crypto does the signing, so this runs unchanged in Node 20+ and in a
// browser, with no dependency.
// =============================================================================

import canonicalize from "canonicalize";
import { sha256 } from "../snapshot.js";

/** A public Ed25519 key as a JSON Web Key (RFC 8037). */
export interface PublicJwk {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
}

/** A private Ed25519 key as a JSON Web Key (RFC 8037). */
export interface PrivateJwk extends PublicJwk {
  d: string;
}

const encoder = new TextEncoder();
// ignoreBOM keeps a byte order mark in the text, where JSON.parse refuses it:
// a JWS header is JSON, and JSON does not begin with one.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// ─── base64url (RFC 7515 §2: no padding) ────────────────────────────────────

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;

/**
 * Decode base64url without padding. Strict (RFC 4648 §3.5): the bits the
 * last character does not use are zero, so one sequence of bytes has one
 * spelling and a signature cannot be written a second way.
 */
export function fromBase64url(text: string): Uint8Array {
  if (!BASE64URL.test(text) || text.length % 4 === 1) {
    throw new Error("not base64url");
  }
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (base64url(bytes) !== text) {
    throw new Error("not canonical base64url");
  }
  return bytes;
}

/**
 * Bytes as Web Crypto takes them. TypeScript 5.7 made `Uint8Array` generic
 * over its buffer; this keeps one spelling for every compiler version.
 */
const forCrypto = (view: Uint8Array): BufferSource => view as BufferSource;

// ─── keys ───────────────────────────────────────────────────────────────────

/** Generate an Ed25519 key pair as JWKs. */
export async function generateKeyPair(): Promise<{ publicJwk: PublicJwk; privateJwk: PrivateJwk }> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const full = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { x: string; d: string };
  return {
    publicJwk: { kty: "OKP", crv: "Ed25519", x: full.x },
    privateJwk: { kty: "OKP", crv: "Ed25519", x: full.x, d: full.d },
  };
}

// PKCS #8 wrapping of a 32-byte Ed25519 private key (RFC 8410 §7).
const PKCS8_ED25519_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

/**
 * The key pair a 32-byte seed stands for (RFC 8032 §5.1.5). The same seed
 * gives the same key in every implementation, which is what fixtures need.
 * Whoever knows the seed holds the key: use `generateKeyPair` for real ones.
 */
export async function keyPairFromSeed(seed: Uint8Array): Promise<{ publicJwk: PublicJwk; privateJwk: PrivateJwk }> {
  if (seed.length !== 32) throw new Error("MAP: an Ed25519 seed is 32 bytes");
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  const key = await crypto.subtle.importKey("pkcs8", forCrypto(pkcs8), "Ed25519", true, ["sign"]);
  const full = (await crypto.subtle.exportKey("jwk", key)) as { x: string; d: string };
  return {
    publicJwk: { kty: "OKP", crv: "Ed25519", x: full.x },
    privateJwk: { kty: "OKP", crv: "Ed25519", x: full.x, d: full.d },
  };
}

/**
 * The JWK thumbprint of a key (RFC 7638): the recommended `kid`, because no
 * other key can claim it.
 */
export function thumbprint(jwk: PublicJwk): string {
  const canonical = canonicalize({ crv: jwk.crv, kty: jwk.kty, x: jwk.x }) as string;
  return base64url(hexToBytes(sha256(canonical)));
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function isPublicJwk(jwk: unknown): jwk is PublicJwk {
  const key = jwk as Partial<PublicJwk> | null;
  return (
    typeof key === "object" &&
    key !== null &&
    key.kty === "OKP" &&
    key.crv === "Ed25519" &&
    typeof key.x === "string"
  );
}

// ─── which 32 bytes are a key (§7) ──────────────────────────────────────────
//
// Not every 32 bytes that a library will take as an Ed25519 public key can
// bind a signer. Under a point of small order, one fixed signature verifies
// for every message: R the neutral element and S zero. Whoever is given such
// a key can "sign" anything, and whoever registered it can deny everything.
// §7 allows one kind of key: the canonical encoding of a point of the
// prime-order subgroup, other than the neutral element. Every key an honest
// generator makes is one. The arithmetic is RFC 8032 §5.1.

const FIELD = 2n ** 255n - 19n;
const GROUP_ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;

const mod = (n: bigint): bigint => {
  const r = n % FIELD;
  return r >= 0n ? r : r + FIELD;
};

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = mod(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = mod(result * square);
    square = mod(square * square);
  }
  return result;
}

const CURVE_D = mod(-121665n * power(121666n, FIELD - 2n));
const SQRT_MINUS_ONE = power(2n, (FIELD - 1n) / 4n);

/** A point in extended coordinates: x = X/Z, y = Y/Z, xy = T/Z. */
type Point = readonly [bigint, bigint, bigint, bigint];
const NEUTRAL: Point = [0n, 1n, 1n, 0n];

/** RFC 8032 §5.1.3, and strict about it: the point 32 bytes encode, if they are the canonical encoding of one. */
function decodePoint(bytes: Uint8Array): Point | undefined {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= FIELD) return undefined; // the same point has a smaller spelling
  const ySquared = mod(y * y);
  const u = mod(ySquared - 1n);
  const v = mod(CURVE_D * ySquared + 1n);
  let x = mod(u * power(v, 3n) * power(u * power(v, 7n), (FIELD - 5n) / 8n));
  const check = mod(v * x * x);
  if (check === mod(-u)) x = mod(x * SQRT_MINUS_ONE);
  else if (check !== u) return undefined; // no x: not on the curve
  if (x === 0n && sign === 1n) return undefined; // zero has one sign
  if ((x & 1n) !== sign) x = mod(-x);
  return [x, y, 1n, mod(x * y)];
}

/** RFC 8032 §5.1.4. The formulas are complete: they also double, and take the neutral element. */
function addPoints(p: Point, q: Point): Point {
  const a = mod((p[1] - p[0]) * (q[1] - q[0]));
  const b = mod((p[1] + p[0]) * (q[1] + q[0]));
  const c = mod(p[3] * 2n * CURVE_D * q[3]);
  const d = mod(p[2] * 2n * q[2]);
  const [e, f, g, h] = [b - a, d - c, d + c, b + a];
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)];
}

function multiply(scalar: bigint, point: Point): Point {
  let result = NEUTRAL;
  let doubled = point;
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) result = addPoints(result, doubled);
    doubled = addPoints(doubled, doubled);
  }
  return result;
}

const isNeutral = (p: Point): boolean => p[0] === 0n && p[1] === p[2];

/**
 * §7 — why 32 bytes are not a key a signer can be bound to, or `undefined`
 * when they are one.
 */
export function keyProblem(bytes: Uint8Array): string | undefined {
  if (bytes.length !== 32) return "an Ed25519 public key is 32 bytes";
  const point = decodePoint(bytes);
  if (point === undefined) return "it is not the canonical encoding of a point of the curve";
  if (isNeutral(point) || !isNeutral(multiply(GROUP_ORDER, point))) {
    return "it is not a point of prime order, so a signature under it binds nobody";
  }
  return undefined;
}

// A key set names few keys and a ledger holds many records: each key is examined once.
const examined = new Map<string, string | undefined>();

// ─── detached JWS ───────────────────────────────────────────────────────────

function signingInput(header: string, payload: string): Uint8Array {
  return encoder.encode(`${header}.${base64url(encoder.encode(payload))}`);
}

/**
 * §6 — the one header a signature may have for a name of the algorithm: the
 * canonical JSON of `{ alg, kid }`, base64url-encoded.
 */
function spelledHeader(alg: "Ed25519" | "EdDSA", kid: string): string {
  return base64url(encoder.encode(canonicalize({ alg, kid }) as string));
}

/**
 * Why a header is refused, for the person who reads the finding. Nothing
 * here decides anything: the header was already refused for not being
 * spelled the one way §6 allows.
 */
function headerProblem(headerPart: string, kid: string): string {
  let header: unknown;
  try {
    header = JSON.parse(decoder.decode(fromBase64url(headerPart)));
  } catch {
    return "header or signature is not base64url-encoded";
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    return "header is not a JSON object";
  }
  const { alg, kid: headerKid } = header as { alg?: unknown; kid?: unknown };
  if ("crit" in header || "b64" in header) return "header carries crit or b64, which MAP does not allow";
  if (alg !== "Ed25519" && alg !== "EdDSA") return `alg ${JSON.stringify(alg)} is not Ed25519`;
  if (headerKid !== kid) return "header kid differs from the entry's actor.kid";
  return "header is not the canonical JSON of alg and kid: it holds something else, or is spelled another way";
}

/**
 * Sign `payload` (the canonical JSON of an entry) and return the detached
 * JWS. The header is canonical JSON, so two writers produce the same string.
 */
export async function signDetached(
  payload: string,
  privateJwk: PrivateJwk,
  kid: string
): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", { ...privateJwk }, "Ed25519", false, ["sign"]);
  const header = spelledHeader("Ed25519", kid);
  const signature = await crypto.subtle.sign("Ed25519", key, forCrypto(signingInput(header, payload)));
  return `${header}..${base64url(new Uint8Array(signature))}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

/**
 * Verify a detached JWS over `payload` with `publicJwk`, requiring the
 * header to name `kid`. Never throws: a malformed signature is a failed one.
 */
export async function verifyDetached(
  sig: string,
  payload: string,
  publicJwk: PublicJwk,
  kid: string
): Promise<SignatureCheck> {
  const parts = sig.split(".");
  if (parts.length !== 3 || parts[1] !== "") {
    return { ok: false, reason: "not a detached compact JWS (header..signature)" };
  }
  const [headerPart, , signaturePart] = parts;

  // §6 — a header has one spelling for each name of the algorithm, and it is
  // compared as text. A verifier that parsed it would be one more JSON
  // reader, and JSON readers differ: one takes a member of five thousand
  // digits and another does not, so one signature would verify here and
  // fail there. RFC 9864 registers "Ed25519" and deprecates "EdDSA"
  // (RFC 8037); both are accepted, since the key fixes the curve either way.
  let spelled: boolean;
  try {
    spelled = headerPart === spelledHeader("Ed25519", kid) || headerPart === spelledHeader("EdDSA", kid);
  } catch {
    spelled = false; // a kid with no canonical form names no header
  }
  if (!spelled) {
    return { ok: false, reason: headerProblem(headerPart, kid) };
  }
  let signature: Uint8Array;
  try {
    signature = fromBase64url(signaturePart);
  } catch {
    return { ok: false, reason: "header or signature is not base64url-encoded" };
  }
  if (!isPublicJwk(publicJwk)) {
    return { ok: false, reason: "key is not an Ed25519 public JWK" };
  }
  if (signature.length !== 64) {
    return { ok: false, reason: "signature is not 64 bytes" };
  }

  // The key is read here, by the same strict rule as the signature, and
  // handed over as bytes: what counts as a key does not depend on how lenient
  // a platform's own JWK reader is.
  let keyBytes: Uint8Array;
  try {
    keyBytes = fromBase64url(publicJwk.x);
  } catch {
    return { ok: false, reason: "key could not be used: x is not base64url-encoded" };
  }
  if (!examined.has(publicJwk.x)) {
    if (examined.size >= 4096) examined.clear();
    examined.set(publicJwk.x, keyProblem(keyBytes));
  }
  const problem = examined.get(publicJwk.x);
  if (problem !== undefined) {
    return { ok: false, reason: `key could not be used: ${problem}` };
  }

  try {
    const key = await crypto.subtle.importKey("raw", forCrypto(keyBytes), "Ed25519", false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "Ed25519",
      key,
      forCrypto(signature),
      forCrypto(signingInput(headerPart, payload))
    );
    return valid ? { ok: true } : { ok: false, reason: "signature does not match the entry" };
  } catch (error) {
    return { ok: false, reason: `key could not be used: ${error instanceof Error ? error.message : String(error)}` };
  }
}
