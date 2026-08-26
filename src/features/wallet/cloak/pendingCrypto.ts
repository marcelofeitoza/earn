import { bytesToHex, hexToBytes } from './hex';

/**
 * AES-256-GCM encryption for the pending private-withdraw record (D2,
 * upgraded 2026-08-07). The record embeds `bytesToHex(serializeUtxo(utxo))`
 * of the shielded output - the SDK's `Utxo` type carries `keypair.privateKey`
 * (the UTXO spend key) alongside `amount`/`blinding`/`mintAddress`, so the
 * plaintext record is a self-sufficient bearer secret: the withdraw leg is
 * relay-sponsored, so `fullWithdraw([utxo], anyRecipient, options)` needs
 * neither `signMessage` nor the connected wallet at all. Encrypting it at
 * rest means a bare localStorage/device read (XSS, a malicious extension, a
 * stolen device backup) is no longer enough to steal the shielded note.
 *
 * This module is deliberately free of any `@cloak.dev/sdk` import (it uses
 * `./hex` instead of the SDK's identical helpers) so the note/pending stores
 * built on it stay outside the SDK's bundle graph - see `config.ts`.
 *
 * Key: AES-256-GCM via WebCrypto (`crypto.subtle`, available in both the
 * browser and Node 20+, so this file needs no polyfill for either the app or
 * the driver). The key material is HKDF-derived from the deterministic
 * `SIGN_IN_MESSAGE` signature (`keys.ts`'s `masterSeed`) that `deriveCloakKeys`
 * already produces on both the run and resume paths - reusing it here adds
 * NO extra wallet prompt. `info` domain-separates this key from every other
 * use of the same master seed (Cloak spend/view keys, UTXO keypair).
 *
 * ⚠️ Exposure this does NOT close: an attacker who both reads this storage
 * entry AND obtains the wallet's `SIGN_IN_MESSAGE` signature (e.g. a
 * malicious dApp that gets the user to sign it, or a compromised Privy
 * session) can re-derive the same key and decrypt the record - the
 * ciphertext protects against a storage-only reader, not against anyone who
 * can also reproduce the signature.
 */

const HKDF_SALT = new TextEncoder().encode(
  'cloak:earn:pending-withdraw:hkdf-salt:v1',
);
const HKDF_INFO = new TextEncoder().encode(
  'cloak:earn:pending-withdraw:aes-gcm-key:v1',
);
const IV_BYTES = 12;

export interface EncryptedPendingPayload {
  readonly v: 1;
  readonly iv: string;
  readonly ciphertext: string;
}

async function deriveEncryptionKey(masterSeed: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    masterSeed as unknown as ArrayBuffer,
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: HKDF_SALT as unknown as ArrayBuffer,
      info: HKDF_INFO as unknown as ArrayBuffer,
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypt `plaintext` (the pending record's JSON) into a JSON-serialized
 * `EncryptedPendingPayload` string - the shape actually written under
 * `cloak:pending:<walletAddress>`. A fresh random 12-byte IV is drawn per
 * call, so re-encrypting the same record twice never produces the same
 * ciphertext.
 */
export async function encryptPendingRecord(
  masterSeed: Uint8Array,
  plaintext: string,
): Promise<string> {
  const key = await deriveEncryptionKey(masterSeed);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as ArrayBuffer },
    key,
    new TextEncoder().encode(plaintext) as unknown as ArrayBuffer,
  );

  const payload: EncryptedPendingPayload = {
    v: 1,
    iv: bytesToHex(iv),
    ciphertext: bytesToHex(new Uint8Array(ciphertext)),
  };
  return JSON.stringify(payload);
}

/**
 * Decrypt a stored `EncryptedPendingPayload` JSON string back into the
 * pending record's plaintext JSON. Throws (does not return null) on a
 * malformed payload or a decryption failure (wrong key, e.g. a different
 * wallet's record, or corrupted storage) - callers decide how to handle
 * that, matching `deserializeUtxo`'s throw-on-malformed convention already
 * used elsewhere in this module.
 */
export async function decryptPendingRecord(
  masterSeed: Uint8Array,
  stored: string,
): Promise<string> {
  const payload = JSON.parse(stored) as Partial<EncryptedPendingPayload>;
  if (
    payload.v !== 1 ||
    typeof payload.iv !== 'string' ||
    typeof payload.ciphertext !== 'string'
  ) {
    throw new Error('Unrecognized pending private-withdraw record format.');
  }

  const key = await deriveEncryptionKey(masterSeed);
  const iv = hexToBytes(payload.iv);
  const ciphertextBytes = hexToBytes(payload.ciphertext);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as unknown as ArrayBuffer },
    key,
    ciphertextBytes as unknown as ArrayBuffer,
  );
  return new TextDecoder().decode(plaintext);
}
