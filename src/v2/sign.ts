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

// ─── detached JWS ───────────────────────────────────────────────────────────

function signingInput(header: string, payload: string): Uint8Array {
  return encoder.encode(`${header}.${base64url(encoder.encode(payload))}`);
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
  const header = base64url(encoder.encode(canonicalize({ alg: "Ed25519", kid }) as string));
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

  let header: unknown;
  let signature: Uint8Array;
  try {
    header = JSON.parse(decoder.decode(fromBase64url(headerPart)));
    signature = fromBase64url(signaturePart);
  } catch {
    return { ok: false, reason: "header or signature is not base64url-encoded" };
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) {
    return { ok: false, reason: "header is not a JSON object" };
  }
  const { alg, kid: headerKid } = header as { alg?: unknown; kid?: unknown };
  if ("crit" in header || "b64" in header) {
    return { ok: false, reason: "header carries crit or b64, which MAP does not allow" };
  }
  // RFC 9864 registers "Ed25519" and deprecates "EdDSA" (RFC 8037); accept
  // both, since the key fixes the curve either way.
  if (alg !== "Ed25519" && alg !== "EdDSA") {
    return { ok: false, reason: `alg ${JSON.stringify(alg)} is not Ed25519` };
  }
  if (headerKid !== kid) {
    return { ok: false, reason: "header kid differs from the entry's actor.kid" };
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
  if (keyBytes.length !== 32) {
    return { ok: false, reason: "key could not be used: an Ed25519 public key is 32 bytes" };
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
