import { describe, expect, it } from 'vitest';

import { bigintToHex, bytesToHex, hexToBigint, hexToBytes } from './hex';

/**
 * These four helpers are local re-implementations of `@cloak.dev/sdk`'s
 * identical exports, duplicated to keep the note/pending stores out of the
 * SDK's bundle graph (see `config.ts`). Their whole justification is
 * byte-for-byte compatibility, so the format is pinned here explicitly rather
 * than compared against the SDK at test time - a test that imports the SDK to
 * check the values would pass even if BOTH sides drifted together.
 */
describe('hex codec', () => {
  it('encodes bytes as lowercase, unprefixed, two chars per byte', () => {
    expect(bytesToHex(new Uint8Array([0x00, 0x0f, 0xa0, 0xff]))).toBe(
      '000fa0ff',
    );
    expect(bytesToHex(new Uint8Array())).toBe('');
  });

  it('round-trips arbitrary bytes', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    expect(hexToBytes(bytesToHex(bytes))).toEqual(bytes);
  });

  it('accepts an optional 0x prefix on decode', () => {
    expect(hexToBytes('0xdeadbeef')).toEqual(hexToBytes('deadbeef'));
  });

  it('rejects malformed hex rather than silently producing zeroes', () => {
    // `parseInt` would return NaN here and the old SDK helper wrote it
    // through as 0, turning a corrupted store into a plausible-looking note.
    expect(() => hexToBytes('zz')).toThrow(/non-hex/);
    expect(() => hexToBytes('abc')).toThrow(/odd length/);
  });

  it('pads bigints to 32 bytes, matching the stored commitment shape', () => {
    expect(bigintToHex(0n)).toBe('0'.repeat(64));
    expect(bigintToHex(255n)).toBe('0'.repeat(62) + 'ff');
    expect(bigintToHex(1n).length).toBe(64);
  });

  it('round-trips bigints through the padded form', () => {
    const value =
      21888242871839275222246405745257275088548364400416034343698204186575808495616n;
    expect(hexToBigint(bigintToHex(value))).toBe(value);
  });
});
