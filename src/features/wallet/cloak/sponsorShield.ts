import {
  bigintToHex,
  createUtxo,
  createZeroUtxo,
  setCircuitsPath,
  transact,
  type MerkleTree,
  type TransactResult,
  type Utxo,
  type UtxoKeypair,
} from '@cloak.dev/sdk';
import { type Connection, type Keypair, type PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';

import { getCloakConfig, shouldUseChainRootForProof } from './config';
import { type CloakReceivingAddress } from './keys';

/**
 * Sponsor-side, recipient-directed shield deposit: a funded Node keypair
 * (models Earn paying a winner) deposits straight into a note owned by a
 * `CloakReceivingAddress` it never needs spend authority over, and embeds a
 * compact encrypted blob on-chain so the winner can later discover it via
 * `shieldedScan.ts`. Ports the PROVEN recipe from
 * `shielded-payout-spike/spike.ts` (see memory
 * `recipient_directed_shielded_delivery.md`). Framework-free, Node-only
 * (`depositorKeypair`, not a wallet-adapter signer) - matches the spike and
 * this file's driver/sponsor-ingress-demo callers.
 *
 * This module also OWNS the compact note wire codec (encrypt here, decrypt
 * + chain-scan extraction re-exported for `shieldedScan.ts` to import) so
 * the format's two halves stay next to each other instead of drifting.
 */

const circuitsUrl = getCloakConfig().circuitsUrl;
if (circuitsUrl) {
  setCircuitsPath(circuitsUrl);
}

// ---- Compact recipient-directed note wire format ----------------------------
//
// plaintext = amount (8B LE) || blinding (32B BE)              = 40 bytes
// wire      = ephemeral_pk (32) || nonce (24) || ciphertext(56) = 112 bytes
//
// Fits the relay's 255-byte chain-notes envelope (`transaction_builder.rs`
// `append_chain_notes_envelope`, u8 note_len) - the stock
// `encryptNoteForRecipient` NoteData JSON blob (~606B) does not and is
// rejected on-chain. PROVEN recipe - see memory
// `recipient_directed_shielded_delivery.md` and `shielded-payout-spike/spike.ts`.

export const COMPACT_NOTE_WIRE_BYTES = 112;

function u64le(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  let remaining = value;
  for (let i = 0; i < 8; i++) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

function readU64le(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i] ?? 0);
  }
  return value;
}

function be32(value: bigint): Uint8Array {
  const hex = value.toString(16).padStart(64, '0').slice(-64);
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function readBe32(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 0; i < 32; i++) {
    value = (value << 8n) | BigInt(bytes[offset + i] ?? 0);
  }
  return value;
}

/** Encrypts `(amount, blinding)` to `recipientPvk` (X25519 public view key). */
export function encryptCompactNoteForRecipient(
  amount: bigint,
  blinding: bigint,
  recipientPvk: Uint8Array,
): Uint8Array {
  const ephemeral = nacl.box.keyPair();
  const shared = nacl.box.before(recipientPvk, ephemeral.secretKey);
  const plaintext = new Uint8Array(40);
  plaintext.set(u64le(amount), 0);
  plaintext.set(be32(blinding), 8);
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.secretbox(plaintext, nonce, shared);
  const wire = new Uint8Array(32 + 24 + ciphertext.length);
  wire.set(ephemeral.publicKey, 0);
  wire.set(nonce, 32);
  wire.set(ciphertext, 56);
  return wire;
}

export interface DecryptedCompactNote {
  readonly amount: bigint;
  readonly blinding: bigint;
}

/**
 * Attempts to decrypt a candidate wire blob with `viewSecretKey` (X25519
 * secret half of the recipient's public view key). Returns `null` (never
 * throws) on any framing/auth failure - the caller trial-decrypts many
 * unrelated candidates and most will legitimately not belong to it.
 */
export function decryptCompactNoteFromWire(
  wire: Uint8Array,
  viewSecretKey: Uint8Array,
): DecryptedCompactNote | null {
  if (wire.length < 56 + 16) return null;
  try {
    const ephemeralPk = wire.slice(0, 32);
    const nonce = wire.slice(32, 56);
    const ciphertext = wire.slice(56);
    const shared = nacl.box.before(ephemeralPk, viewSecretKey);
    const plaintext = nacl.secretbox.open(ciphertext, nonce, shared);
    if (!plaintext || plaintext.length !== 40) return null;
    return {
      amount: readU64le(plaintext, 0),
      blinding: readBe32(plaintext, 8),
    };
  } catch {
    return null;
  }
}

/**
 * Pulls candidate compact-blob wires out of one instruction's raw data, per
 * the relay's chain-notes envelope framing: `[0x02, count, len, bytes...]`
 * (`CHAIN_NOTES_OFFSET_TRANSACT`). Pure/offline - `shieldedScan.ts` calls
 * this per instruction of every scanned transaction.
 */
export function extractCandidateBlobsFromInstructionData(
  data: Uint8Array,
): Uint8Array[] {
  const wires: Uint8Array[] = [];
  if (data.length < 2) return wires;
  for (let start = 0; start < data.length - 2; start++) {
    if (data[start] !== 0x02) continue;
    const count = data[start + 1];
    if (count === undefined || count < 1 || count > 4) continue;
    let offset = start + 2;
    let framingOk = true;
    const found: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      if (offset + 1 > data.length) {
        framingOk = false;
        break;
      }
      const len = data[offset];
      offset += 1;
      if (len === undefined || offset + len > data.length) {
        framingOk = false;
        break;
      }
      found.push(data.slice(offset, offset + len));
      offset += len;
    }
    if (framingOk && found.length === count) {
      wires.push(...found);
      break;
    }
  }
  return wires;
}

// ---- Sponsor-side deposit ----------------------------------------------------

export interface SponsorShieldParams {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly relayUrl: string;
  /** Node-side depositor (fresh/funded keypair) - matches the proven spike's sponsor model. */
  readonly sponsorKeypair: Keypair;
  /** PUBLIC-ONLY - opaque to this function, never inspected for private material. */
  readonly winnerAddress: CloakReceivingAddress;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly onProgress?: (status: string) => void;
}

export interface SponsorShieldResult {
  readonly signature: string;
  readonly commitmentHex: string;
  readonly blobBytes: number;
  /** Pass as `cachedMerkleTree` to a following spend to skip a relay refetch. */
  readonly merkleTree: MerkleTree | undefined;
}

export async function sponsorShieldToWinner(
  params: SponsorShieldParams,
): Promise<SponsorShieldResult> {
  const {
    connection,
    programId,
    relayUrl,
    sponsorKeypair,
    winnerAddress,
    mint,
    amountRaw,
    onProgress,
  } = params;

  // Recipient (winner-owned) output UTXO: keypair.privateKey = 0n - the
  // sponsor never learns or needs the winner's UTXO private key, only the
  // public field-element publicKey shared in winnerAddress.
  const winnerUtxoPubkey = BigInt(winnerAddress.utxo_pubkey);
  const recipientKeypair: UtxoKeypair = {
    privateKey: 0n,
    publicKey: winnerUtxoPubkey,
  };
  const outputUtxo: Utxo = await createUtxo(amountRaw, recipientKeypair, mint);

  const winnerPvk = Uint8Array.from(Buffer.from(winnerAddress.pvk_hex, 'hex'));
  const wire = encryptCompactNoteForRecipient(
    amountRaw,
    outputUtxo.blinding,
    winnerPvk,
  );
  if (wire.length > 255) {
    throw new Error(
      `Compact note wire (${wire.length}B) exceeds the relay's 255-byte chain-notes envelope limit.`,
    );
  }
  const blobBase64 = Buffer.from(wire).toString('base64');

  const zeroInput = await createZeroUtxo(mint);
  const result: TransactResult = await transact(
    {
      inputUtxos: [zeroInput],
      outputUtxos: [outputUtxo],
      externalAmount: amountRaw,
      depositor: sponsorKeypair.publicKey,
    },
    {
      connection,
      programId,
      relayUrl,
      depositorKeypair: sponsorKeypair,
      walletPublicKey: sponsorKeypair.publicKey,
      encryptedNotes: [blobBase64],
      enforceViewingKeyRegistration: false,
      useChainRootForProof: shouldUseChainRootForProof(relayUrl),
      onProgress,
    },
  );

  const commitment = result.outputUtxos[0]?.commitment;
  if (commitment === undefined) {
    throw new Error('Sponsor deposit returned no output commitment.');
  }

  return {
    signature: result.signature,
    commitmentHex: bigintToHex(commitment),
    blobBytes: wire.length,
    merkleTree: result.merkleTree,
  };
}
