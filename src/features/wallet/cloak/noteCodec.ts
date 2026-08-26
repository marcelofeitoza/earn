import {
  computeUtxoCommitment,
  type Utxo,
  type UtxoKeypair,
} from '@cloak.dev/sdk';
import { PublicKey } from '@solana/web3.js';

import { bigintToHex, hexToBigint } from './hex';
import { type StoredCloakNote, type StoredNoteSource } from './noteStore';

/**
 * The `@cloak.dev/sdk`-coupled half of `noteStore.ts`: converting between a
 * persisted `StoredCloakNote` and a spendable SDK `Utxo`.
 *
 * Split out of `noteStore.ts` purely for bundling: the store itself is
 * reachable from the always-mounted `WalletDrawer` (via `shieldedBalance.ts`
 * -> `useShieldedBalance`), and anything it imports lands in every page's
 * bundle. Only code that is already loading the SDK - `shieldedScan.ts` and
 * `unshieldFromStore.ts`, both reached through a dynamic `import()` - needs
 * these conversions, so they live here instead. See `config.ts`'s module
 * comment for the full rationale.
 */

/**
 * Reconstructs a spendable SDK `Utxo` from a stored record and the caller's
 * (re-derived, never persisted) `utxoKeypair`. Synchronous - the commitment
 * is already known, so no Poseidon recomputation is needed here.
 */
export function storedNoteToUtxo(
  note: StoredCloakNote,
  keypair: UtxoKeypair,
): Utxo {
  return {
    amount: BigInt(note.amount),
    keypair,
    blinding: hexToBigint(note.blinding),
    mintAddress: new PublicKey(note.mintAddress),
    index: note.leafIndex ?? undefined,
    commitment: hexToBigint(note.commitment),
  };
}

/**
 * Converts a spendable `Utxo` (freshly discovered, or a spend's change
 * output) into the store's persisted shape. Reuses `utxo.commitment` when
 * already set (avoids a redundant Poseidon call); computes it otherwise.
 */
export async function utxoToStoredNote(
  utxo: Utxo,
  source: StoredNoteSource,
  firstSeenSlot: number,
  leafIndex: number | null,
): Promise<StoredCloakNote> {
  const commitment = utxo.commitment ?? (await computeUtxoCommitment(utxo));
  return {
    commitment: bigintToHex(commitment),
    amount: utxo.amount.toString(),
    blinding: bigintToHex(utxo.blinding),
    mintAddress: utxo.mintAddress.toBase58(),
    leafIndex,
    status: 'unspent',
    source,
    firstSeenSlot,
  };
}

/**
 * Reads a `Utxo`'s commitment as the same hex shape stored in
 * `StoredCloakNote.commitment`. Throws if the commitment hasn't been
 * computed yet - callers spending a note must resolve it first (e.g. via
 * `privateWithdraw.ts`'s `resolveUtxoLeafIndex`), so a missing commitment
 * here indicates an integration bug, not a legitimate empty state.
 */
export function commitmentHexOf(utxo: Utxo): string {
  if (utxo.commitment === undefined) {
    throw new Error(
      'UTXO is missing a commitment - expected it to be resolved (e.g. via computeUtxoCommitment/resolveUtxoLeafIndex) before this call.',
    );
  }
  return bigintToHex(utxo.commitment);
}
