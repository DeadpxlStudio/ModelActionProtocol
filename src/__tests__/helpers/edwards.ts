// =============================================================================
// Ed25519 points in affine coordinates, for tests only.
//
// src/v2/sign.ts decides which 32 bytes are a key with arithmetic in extended
// coordinates. This is the textbook form of the same curve (RFC 8032 §5.1:
// -x² + y² = 1 + d·x²·y²), written separately and sharing no code with it, so
// that a test can build a point the code under test has to judge.
// =============================================================================

const P = 2n ** 255n - 19n;

const mod = (n: bigint): bigint => ((n % P) + P) % P;

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = mod(result * b);
    b = mod(b * b);
  }
  return result;
}

const inverse = (n: bigint): bigint => pow(n, P - 2n);
const D = mod(-121665n * inverse(121666n));

export type Affine = { x: bigint; y: bigint };

export const ed25519 = {
  /** The point 32 bytes encode, taking any encoding a lenient decoder takes; undefined off the curve. */
  decode(bytes: Uint8Array): Affine | undefined {
    let y = 0n;
    for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
    const sign = y >> 255n;
    y = mod(y & ((1n << 255n) - 1n));
    const xx = mod((y * y - 1n) * inverse(D * y * y + 1n));
    let x = pow(xx, (P + 3n) / 8n);
    if (mod(x * x) !== xx) x = mod(x * pow(2n, (P - 1n) / 4n));
    if (mod(x * x) !== xx) return undefined;
    if ((x & 1n) !== sign) x = mod(-x);
    return { x, y };
  },

  encode({ x, y }: Affine): Uint8Array {
    const bytes = new Uint8Array(32);
    let n = y | ((x & 1n) << 255n);
    for (let i = 0; i < 32; i++) {
      bytes[i] = Number(n & 255n);
      n >>= 8n;
    }
    return bytes;
  },

  /** The addition law of a twisted Edwards curve with a = -1. */
  add(p: Affine, q: Affine): Affine {
    const t = mod(D * p.x * q.x * p.y * q.y);
    return {
      x: mod((p.x * q.y + p.y * q.x) * inverse(1n + t)),
      y: mod((p.y * q.y + p.x * q.x) * inverse(1n - t)),
    };
  },
};
