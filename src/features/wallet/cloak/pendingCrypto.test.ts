import { describe, expect, it } from 'vitest';

import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';

const seed = new Uint8Array(64).fill(3);
const otherSeed = new Uint8Array(64).fill(4);

describe('pending record encryption', () => {
  it('round-trips a record for the same wallet seed', async () => {
    const plaintext = JSON.stringify({ stage: 'shielded', amountRaw: '123' });
    const stored = await encryptPendingRecord(seed, plaintext);
    expect(await decryptPendingRecord(seed, stored)).toBe(plaintext);
  });

  it('never stores the plaintext', async () => {
    // The pending record embeds a serialized UTXO, which is a bearer secret:
    // anyone who reads it can redirect the shielded funds. Encryption at rest
    // is the whole point of this module.
    const stored = await encryptPendingRecord(seed, 'sensitive-utxo-hex');
    expect(stored).not.toContain('sensitive-utxo-hex');
  });

  it('draws a fresh IV per call, so the same record never repeats a ciphertext', async () => {
    const a = await encryptPendingRecord(seed, 'same');
    const b = await encryptPendingRecord(seed, 'same');
    expect(a).not.toBe(b);
    expect(await decryptPendingRecord(seed, a)).toBe('same');
    expect(await decryptPendingRecord(seed, b)).toBe('same');
  });

  it('cannot be decrypted with a different wallet signature', async () => {
    const stored = await encryptPendingRecord(seed, 'secret');
    await expect(decryptPendingRecord(otherSeed, stored)).rejects.toThrow();
  });

  it('rejects a tampered ciphertext (AES-GCM is authenticated)', async () => {
    const stored = await encryptPendingRecord(seed, 'secret');
    const payload = JSON.parse(stored) as { ciphertext: string };
    const flipped = payload.ciphertext.startsWith('0')
      ? `1${payload.ciphertext.slice(1)}`
      : `0${payload.ciphertext.slice(1)}`;
    await expect(
      decryptPendingRecord(
        seed,
        JSON.stringify({ ...payload, ciphertext: flipped }),
      ),
    ).rejects.toThrow();
  });

  it('throws a recognisable error on an unversioned/foreign payload', async () => {
    // Callers must be able to tell "cannot read" apart from "nothing pending".
    await expect(
      decryptPendingRecord(seed, JSON.stringify({ v: 2, iv: 'aa' })),
    ).rejects.toThrow(/Unrecognized pending/);
    await expect(decryptPendingRecord(seed, 'not json')).rejects.toThrow();
  });
});
