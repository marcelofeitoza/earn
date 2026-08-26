import {
  computeUtxoCommitment,
  getNkFromUtxoPrivateKey,
  scanRecipientDeliveryNotes,
  verifyUtxos,
  type DeliveredNote,
} from '@cloak.dev/sdk';
import { type Connection, PublicKey } from '@solana/web3.js';

import { bigintToHex } from './hex';
import { type CloakKeys } from './keys';
import { commitmentHexOf, storedNoteToUtxo } from './noteCodec';
import {
  listUnspentNotes,
  loadNoteStore,
  markSpent,
  mutateNoteStore,
  upsertNotes,
  type NoteStorageBackend,
  type StoredCloakNote,
} from './noteStore';
import { assertCloakSdkConstants } from './sdkConstants';

/**
 * Winner-side discovery of shielded notes, and reconciliation of tracked notes
 * against on-chain nullifier state.
 *
 * ⚠️ REWRITTEN FOR v3 (ceremony-2026-08-07). The previous implementation walked
 * `getSignaturesForAddress` over the shield-pool program, pulled candidate
 * blobs out of raw instruction data framed as `[0x02, count, len, ...]`, and
 * trial-decrypted each with the Cloak keypair's public view key. Every part of
 * that is wrong against v3:
 *
 *   - Recipient-addressed notes are no longer embedded in the transact
 *     instruction. The relay publishes them to a dedicated registry as a
 *     "CLKD1" SPL Memo on a transaction touching the `cloak_delivery_registry`
 *     PDA, which is what makes them enumerable at all.
 *   - The envelope is sealed to `deriveViewingKeyFromNk(nk).publicKey` - the
 *     incoming viewing base - not to `cloakKeyPair.view.pvk_hex`.
 *   - The registry's declared commitment is written by the relay and is NOT
 *     covered by the envelope's Poly1305 tag, so a carrier can claim any
 *     commitment. Only recomputing `Poseidon(amount, ownerPubkey, blinding,
 *     mint)` binds it; the SDK does that when given `ownerUtxoPublicKey`, and
 *     this module requires that verification before accepting a note.
 *
 * So discovery is now the SDK's `scanRecipientDeliveryNotes` rather than a
 * hand-rolled sweep. That also removes the per-mint pagination, the signature
 * cursor, and the transaction batching this file used to own: the registry is
 * a much smaller keyspace than the program's whole history, and the SDK owns
 * the traversal.
 */

export interface ShieldedScanParams {
  readonly connection: Connection;
  readonly programId: PublicKey;
  /** Pool mints to resolve discovered notes against. */
  readonly mints: readonly PublicKey[];
  readonly keys: CloakKeys;
  readonly walletAddress: string;
  readonly store: NoteStorageBackend;
  readonly onProgress?: (status: string) => void;
}

export interface ShieldedScanResult {
  readonly newNotesFound: number;
  readonly notesReconciledSpent: number;
  /** Carriers seen whose declared commitment did not survive recomputation. */
  readonly unverifiedCarriers: number;
  readonly rpcCalls: number;
  /**
   * Commitments (lowercase hex) whose spent/unspent status this pass actually
   * established on chain.
   *
   * Replaces the old `complete` flag. That flag reported whether a paginated
   * sweep reached its slot floor, which v3 has no equivalent of - the registry
   * is swept whole. What a caller genuinely needs is narrower: "was THIS note
   * checked?", because a note with no resolved leaf index is skipped by
   * `verifyUtxos` and its absence from the spent list means nothing.
   * `resolvePendingCloakUnshield` depends on that distinction to avoid
   * reporting a submitted spend as never-submitted.
   */
  readonly reconciledCommitments: readonly string[];
}

/**
 * Accepts a delivered note only when the SDK could bind its declared
 * commitment to the decrypted contents AND resolve it to one of our pool
 * mints. Anything else is a carrier we cannot prove belongs to us, and
 * counting it as balance would let a third party inflate what the UI shows.
 */
function isAcceptable(
  note: DeliveredNote,
  mintKeys: ReadonlySet<string>,
): boolean {
  return (
    note.commitmentVerified &&
    note.mint !== undefined &&
    mintKeys.has(note.mint)
  );
}

export async function scanForShieldedNotes(
  params: ShieldedScanParams,
): Promise<ShieldedScanResult> {
  const {
    connection,
    programId,
    mints,
    keys,
    walletAddress,
    store,
    onProgress,
  } = params;

  assertCloakSdkConstants();

  // v3 discovery is keyed on `nk`, deterministic from the UTXO spend key and
  // never persisted - same property the rest of this feature relies on.
  const nk = getNkFromUtxoPrivateKey(keys.utxoKeypair.privateKey);
  const mintKeys = new Set(mints.map((mint) => mint.toBase58()));

  onProgress?.('scanning-delivery-registry');
  const { notes: delivered, rpcCalls } = await scanRecipientDeliveryNotes({
    connection,
    programId,
    viewingKeyNk: nk,
    // Without this the SDK cannot check the carrier's declared commitment, and
    // every note would come back `commitmentVerified: false`.
    ownerUtxoPublicKey: keys.utxoKeypair.publicKey,
    mints: [...mints],
    onStatus: onProgress,
  });

  const state = await loadNoteStore(store, walletAddress, keys.masterSeed);
  const known = new Set(
    state.notes.map((note) => note.commitment.toLowerCase()),
  );

  let unverifiedCarriers = 0;
  const discovered: StoredCloakNote[] = [];
  for (const note of delivered) {
    if (!isAcceptable(note, mintKeys)) {
      unverifiedCarriers += 1;
      continue;
    }
    const commitment = bigintToHex(
      await commitmentOf(note, keys.utxoKeypair.publicKey),
    );
    if (known.has(commitment.toLowerCase())) continue;
    known.add(commitment.toLowerCase());
    discovered.push({
      commitment,
      amount: note.amount.toString(),
      blinding: bigintToHex(note.blinding),
      mintAddress: note.mint!,
      // The registry does not carry a leaf index; `unshieldFromStore` resolves
      // the authoritative one against a fresh relay tree at spend time.
      leafIndex: null,
      status: 'unspent',
      source: 'sponsor',
      firstSeenSlot: note.blockTime ?? 0,
    });
  }

  // ---- Nullifier reconciliation ------------------------------------------
  //
  // A note may have been spent from another device or session, so tracked
  // -unspent notes are checked against on-chain nullifier state. Notes with no
  // resolved leaf index are skipped: `verifyUtxos` needs an index to compute a
  // nullifier, and spending re-resolves it anyway.
  onProgress?.('reconciling');
  const withDiscovered = upsertNotes(state, discovered);
  const spentCommitments: string[] = [];
  const reconciledCommitments: string[] = [];
  for (const mint of mints) {
    const checkable = listUnspentNotes(withDiscovered, mint.toBase58()).filter(
      (note): note is StoredCloakNote & { leafIndex: number } =>
        note.leafIndex !== null,
    );
    if (checkable.length === 0) continue;
    reconciledCommitments.push(
      ...checkable.map((note) => note.commitment.toLowerCase()),
    );
    const { spent } = await verifyUtxos(
      checkable.map((note) => storedNoteToUtxo(note, keys.utxoKeypair)),
      connection,
      programId,
    );
    spentCommitments.push(...spent.map((utxo) => commitmentHexOf(utxo)));
  }

  // Replay onto the freshest persisted state - a concurrent unshield may have
  // marked notes spent while this scan was running. See `mutateNoteStore`.
  await mutateNoteStore(store, walletAddress, keys.masterSeed, (latest) =>
    markSpent(
      { ...upsertNotes(latest, discovered), lastScanAtMs: Date.now() },
      spentCommitments,
    ),
  );

  return {
    newNotesFound: discovered.length,
    notesReconciledSpent: spentCommitments.length,
    unverifiedCarriers,
    rpcCalls,
    reconciledCommitments,
  };
}

/**
 * Recomputes a delivered note's commitment. The SDK already verified this
 * internally to set `commitmentVerified`, but it does not hand the value back,
 * and the note store is keyed on it.
 */
async function commitmentOf(
  note: DeliveredNote,
  ownerPublicKey: bigint,
): Promise<bigint> {
  return computeUtxoCommitment({
    amount: note.amount,
    keypair: { privateKey: 0n, publicKey: ownerPublicKey },
    blinding: note.blinding,
    mintAddress: new PublicKey(note.mint!),
  });
}
