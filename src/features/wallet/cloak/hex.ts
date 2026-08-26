/**
 * Minimal hex codec, byte-compatible with `@cloak.dev/sdk`'s `bytesToHex` /
 * `hexToBytes` (lowercase, unprefixed, two chars per byte).
 *
 * Duplicated rather than imported so `pendingCrypto.ts` and `noteStore.ts` -
 * both reachable from eagerly-mounted React components - stay free of any
 * `@cloak.dev/sdk` import. See `config.ts`'s module comment for why that
 * boundary matters (the SDK drags snarkjs/ffjavascript/circomlibjs with it).
 * `sdkConstants.ts`-style drift is not a risk here: hex encoding is fixed by
 * the format, not by an SDK constant, and `hex.test.ts` pins both directions.
 */

const HEX_ALPHABET = '0123456789abcdef';

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += HEX_ALPHABET[(byte >> 4) & 0x0f];
    out += HEX_ALPHABET[byte & 0x0f];
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (normalized.length % 2 !== 0) {
    throw new Error(`Hex string has an odd length: ${normalized.length}`);
  }
  const out = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`Hex string contains a non-hex character: ${hex}`);
    }
    out[i] = byte;
  }
  return out;
}

/** Matches the SDK's `bigintToHex`: 32-byte big-endian, zero-padded to 64 chars. */
export function bigintToHex(value: bigint): string {
  return value.toString(16).padStart(64, '0');
}

/** Matches the SDK's `hexToBigint`. */
export function hexToBigint(hex: string): bigint {
  const normalized = hex.startsWith('0x') ? hex.slice(2) : hex;
  return normalized.length === 0 ? 0n : BigInt(`0x${normalized}`);
}
