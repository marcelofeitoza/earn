import {
  buildMerkleTreeFromRelay,
  partialWithdraw,
  selectUtxos,
  type TransactResult,
  type Utxo,
} from '@cloak.dev/sdk';
import { type Connection, PublicKey } from '@solana/web3.js';

import { getCloakConfig } from './config';
import { type CloakKeys } from './keys';
import {
  commitmentHexOf,
  listUnspentNotes,
  loadNoteStore,
  markSpent,
  saveNoteStore,
  storedNoteToUtxo,
  upsertNotes,
  utxoToStoredNote,
  type NoteStorageBackend,
} from './noteStore';
import {
  buildTransactOptions,
  resolveUtxoLeafIndex,
  withRelayCacheRetry,
} from './privateWithdraw';

/**
 * Spends winner-owned notes tracked in the local `noteStore.ts`: selects
 * unspent notes covering `withdrawAmount`, `partialWithdraw`s to a public
 * recipient (relay-sponsored, no depositor signature - reuses
 * `privateWithdraw.ts`'s relay-tree build / leaf-index resolution /
 * retry helpers), marks the spent inputs `'spent'`, and persists the
 * returned in-process change UTXO as a new `source: 'change'` note. This
 * closes the change-note gap: the store never needs to rediscover a change
 * note by rescanning the chain, since `TransactResult.outputUtxos` hands it
 * back directly. Framework-free.
 */

export type UnshieldFromStorePreflightReason =
  | 'no-shielded-balance'
  | 'insufficient-shielded-balance';

export class UnshieldFromStorePreflightError extends Error {
  readonly reason: UnshieldFromStorePreflightReason;

  constructor(reason: UnshieldFromStorePreflightReason, message: string) {
    super(message);
    this.name = 'UnshieldFromStorePreflightError';
    this.reason = reason;
  }
}

export interface UnshieldFromStoreParams {
  readonly connection: Connection;
  readonly keys: CloakKeys;
  readonly walletAddress: string;
  readonly store: NoteStorageBackend;
  readonly mint: PublicKey;
  readonly withdrawAmount: bigint;
  readonly recipient: PublicKey;
  readonly onProgress?: (status: string) => void;
}

export interface UnshieldFromStoreResult {
  readonly signature: string;
  readonly spentCommitments: readonly string[];
  /** Amount persisted as a new `'change'` note, or `null` if there was none. */
  readonly changeAmount: bigint | null;
}

export async function unshieldFromStore(
  params: UnshieldFromStoreParams,
): Promise<UnshieldFromStoreResult> {
  const {
    connection,
    keys,
    walletAddress,
    store,
    mint,
    withdrawAmount,
    recipient,
    onProgress,
  } = params;
  const config = getCloakConfig();
  const programId = new PublicKey(config.programId);
  const mintKey = mint.toBase58();

  let state = await loadNoteStore(store, walletAddress, keys.masterSeed);
  const unspent = listUnspentNotes(state, mintKey);
  if (unspent.length === 0) {
    throw new UnshieldFromStorePreflightError(
      'no-shielded-balance',
      `No unspent shielded notes found for mint ${mintKey}.`,
    );
  }

  const candidateUtxos: Utxo[] = unspent.map((note) =>
    storedNoteToUtxo(note, keys.utxoKeypair),
  );
  const selected = selectUtxos(candidateUtxos, withdrawAmount);
  if (!selected) {
    const total = candidateUtxos.reduce((sum, utxo) => sum + utxo.amount, 0n);
    throw new UnshieldFromStorePreflightError(
      'insufficient-shielded-balance',
      `Shielded balance ${total.toString()} for mint ${mintKey} cannot cover withdraw amount ${withdrawAmount.toString()}.`,
    );
  }

  onProgress?.('resolving-merkle-tree');
  const cachedMerkleTree = await withRelayCacheRetry(() =>
    buildMerkleTreeFromRelay(config.relayUrl, {
      mint,
      sync: true,
      repair: true,
    }),
  );
  for (const utxo of selected) {
    await resolveUtxoLeafIndex(utxo, cachedMerkleTree, mintKey);
  }
  const spentCommitments = selected.map((utxo) => commitmentHexOf(utxo));

  const transactOptions = buildTransactOptions({
    connection,
    programId,
    relayUrl: config.relayUrl,
  });

  onProgress?.('withdrawing');
  const result: TransactResult = await partialWithdraw(
    selected,
    recipient,
    withdrawAmount,
    { ...transactOptions, cachedMerkleTree, onProgress },
  );

  state = markSpent(state, spentCommitments);

  const changeUtxo = result.outputUtxos[0] ?? null;
  let changeAmount: bigint | null = null;
  if (changeUtxo && changeUtxo.amount > 0n) {
    const currentSlot = await connection.getSlot('confirmed');
    const changeNote = await utxoToStoredNote(
      changeUtxo,
      'change',
      currentSlot,
      changeUtxo.index ?? null,
    );
    state = upsertNotes(state, [changeNote]);
    changeAmount = changeUtxo.amount;
  }

  await saveNoteStore(store, walletAddress, keys.masterSeed, state);

  return {
    signature: result.signature,
    spentCommitments,
    changeAmount,
  };
}
