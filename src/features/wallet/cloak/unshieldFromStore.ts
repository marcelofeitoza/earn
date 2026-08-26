import {
  buildMerkleTreeFromRelay,
  createRecoverableDepositUtxo,
  getNkFromUtxoPrivateKey,
  randomDepositNoteSalt,
  selectUtxos,
  transact,
  type TransactResult,
  type Utxo,
} from '@cloak.dev/sdk';
import { type Connection, PublicKey } from '@solana/web3.js';

import {
  estimateCloakFee,
  getCloakConfig,
  isCloakAmountAboveFee,
} from './config';
import { type CloakKeys } from './keys';
import {
  commitmentHexOf,
  storedNoteToUtxo,
  utxoToStoredNote,
} from './noteCodec';
import {
  listUnspentNotes,
  loadNoteStore,
  markSpent,
  mutateNoteStore,
  upsertNotes,
  type NoteStorageBackend,
} from './noteStore';
import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';
import {
  hasPendingCloakUnshield,
  pendingUnshieldStoreKey,
} from './pendingFlags';
import {
  buildTransactOptions,
  resolveUtxoLeafIndex,
  withRelayCacheRetry,
} from './privateWithdraw';
import { assertCloakSdkConstants } from './sdkConstants';
import { scanForShieldedNotes } from './shieldedScan';

/**
 * Spends winner-owned notes tracked in the local `noteStore.ts`: selects
 * unspent notes covering `withdrawAmount`, spends them to a public
 * recipient (relay-sponsored, no depositor signature - reuses
 * `privateWithdraw.ts`'s relay-tree build / leaf-index resolution /
 * retry helpers), marks the spent inputs `'spent'`, and persists the
 * returned in-process change UTXO as a new `source: 'change'` note.
 *
 * CRASH SAFETY (mirrors `privateWithdraw.ts`'s D2 pattern):
 *
 * 1. A pre-spend checkpoint (`savePendingCloakUnshield`) is persisted
 *    BEFORE the spend is submitted, capturing the input notes about to be
 *    consumed. It's cleared only after the note store is updated, so its
 *    mere presence is a crash signal. `resolvePendingCloakUnshield` below is
 *    the reader that turns that signal into an actual recovery, and
 *    `CloakUnshieldFlow` surfaces it - a checkpoint nothing ever reads would
 *    be storage growth, not crash safety.
 *
 * 2. The change UTXO is made CHAIN-RECOVERABLE from `nk` alone. It is built by
 *    `createRecoverableDepositUtxo`, which derives the note's secrets from the
 *    owner's incoming viewing base plus a salt; that salt is published in the
 *    transaction's own chain note (`chainNoteViewingKeyNk` + `chainNoteSalt`).
 *    A crash between the spend confirming and the note-store write no longer
 *    strands the change: a cold `(rpc, programId, nk)` scan rebuilds it in
 *    spendable form.
 *
 *    Why not `partialWithdraw()`: it builds its own change UTXO internally with
 *    a fresh random blinding, so the caller cannot anchor it to a salt and the
 *    output is only recoverable if the caller happens to persist it. Building
 *    the output here - which is all `partialWithdraw` does under the hood,
 *    including the >2-input consolidation loop below - is what lets every
 *    output this function creates carry a recoverable anchor.
 */

// ---- Pending-checkpoint persistence (crash safety, mirrors privateWithdraw.ts) --

export interface CloakPendingUnshield {
  readonly stage: 'spending';
  readonly walletAddress: string;
  readonly mint: string;
  readonly withdrawAmount: string;
  readonly recipient: string;
  /** Commitments (hex) of the input notes this spend is about to consume. */
  readonly spentCommitments: readonly string[];
}

async function getPendingCloakUnshield(
  store: NoteStorageBackend,
  walletAddress: string,
  masterSeed: Uint8Array,
): Promise<CloakPendingUnshield | null> {
  const raw = await store.get(pendingUnshieldStoreKey(walletAddress));
  if (!raw) return null;
  const plaintext = await decryptPendingRecord(masterSeed, raw);
  return JSON.parse(plaintext) as CloakPendingUnshield;
}

async function savePendingCloakUnshield(
  store: NoteStorageBackend,
  masterSeed: Uint8Array,
  record: CloakPendingUnshield,
): Promise<void> {
  const encrypted = await encryptPendingRecord(
    masterSeed,
    JSON.stringify(record),
  );
  await store.set(pendingUnshieldStoreKey(record.walletAddress), encrypted);
}

async function clearPendingCloakUnshield(
  store: NoteStorageBackend,
  walletAddress: string,
): Promise<void> {
  await store.remove(pendingUnshieldStoreKey(walletAddress));
}

export type PendingUnshieldOutcome =
  /** The spend landed: its inputs are nullified on chain and the checkpoint is cleared. */
  | 'settled'
  /**
   * The spend did not land. The inputs are still unspent and spendable, the
   * checkpoint has been cleared, and the user can simply retry the withdraw.
   */
  | 'not-submitted'
  /**
   * The relay/RPC could not answer yet (sync lag). Nothing was changed and the
   * checkpoint is left in place so the next attempt can resolve it.
   */
  | 'indeterminate';

export interface PendingUnshieldResolution {
  readonly outcome: PendingUnshieldOutcome;
  readonly record: CloakPendingUnshield;
  /** Notes rediscovered from chain during reconciliation (includes recovered change). */
  readonly notesRecovered: number;
}

export interface ResolvePendingUnshieldParams {
  readonly connection: Connection;
  readonly keys: CloakKeys;
  readonly walletAddress: string;
  readonly store: NoteStorageBackend;
  readonly onProgress?: (status: string) => void;
}

/**
 * Reads a pre-spend checkpoint left behind by a crashed/abandoned
 * `unshieldFromStore` and settles it against chain state.
 *
 * A checkpoint means "a spend of these specific notes was submitted, but the
 * local bookkeeping never finished". Only the chain can say which happened,
 * and the answer is already available through the normal scan: it reconciles
 * tracked notes against on-chain nullifiers AND rediscovers the spend's
 * self-addressed change note. So this runs one scan and then reads the
 * result:
 *
 * - every checkpointed input now marked spent -> the spend landed. The
 *   change (if any) has been rediscovered from chain by the same scan, so
 *   the local store is correct again and the checkpoint can go.
 * - none of them spent -> the spend never landed. The notes are still
 *   spendable, so the checkpoint has served its purpose and can also go;
 *   the user simply retries.
 * - a partial/unknown answer (relay still syncing) -> change nothing and
 *   leave the checkpoint for the next attempt.
 *
 * Deliberately never reports success on a spend it could not confirm, for
 * the same reason `resumePrivateWithdraw` refuses to auto-clear on
 * `UtxoAlreadySpentError`.
 */
export async function resolvePendingCloakUnshield(
  params: ResolvePendingUnshieldParams,
): Promise<PendingUnshieldResolution | null> {
  const { connection, keys, walletAddress, store, onProgress } = params;

  if (!(await hasPendingCloakUnshield(store, walletAddress))) return null;
  const record = await getPendingCloakUnshield(
    store,
    walletAddress,
    keys.masterSeed,
  );
  if (!record) return null;

  assertCloakSdkConstants();
  const config = getCloakConfig();

  onProgress?.('reconciling');
  const scan = await scanForShieldedNotes({
    connection,
    programId: new PublicKey(config.programId),
    mints: [new PublicKey(record.mint)],
    keys,
    walletAddress,
    store,
    onProgress,
  });

  const state = await loadNoteStore(store, walletAddress, keys.masterSeed);
  const byCommitment = new Map(
    state.notes.map((note) => [note.commitment.toLowerCase(), note]),
  );
  const statuses = record.spentCommitments.map(
    (commitment) => byCommitment.get(commitment.toLowerCase())?.status,
  );
  const allSpent = statuses.every((status) => status === 'spent');
  const allUnspent = statuses.every((status) => status === 'unspent');

  // "Still unspent" is only evidence if the scan actually established it. A
  // note whose leaf index is unresolved is skipped by the nullifier check, so
  // its absence from the spent list says nothing - treating that as
  // "never submitted" would tell the user their funds are safe when the spend
  // may well have landed.
  const reconciled = new Set(scan.reconciledCommitments);
  const allChecked = record.spentCommitments.every((commitment) =>
    reconciled.has(commitment.toLowerCase()),
  );

  if (allSpent) {
    await clearPendingCloakUnshield(store, walletAddress);
    return { outcome: 'settled', record, notesRecovered: scan.newNotesFound };
  }
  if (allUnspent && allChecked) {
    await clearPendingCloakUnshield(store, walletAddress);
    return {
      outcome: 'not-submitted',
      record,
      notesRecovered: scan.newNotesFound,
    };
  }
  return {
    outcome: 'indeterminate',
    record,
    notesRecovered: scan.newNotesFound,
  };
}

// ---- Chain-recoverable output construction (v3) ----------------------------

/**
 * Builds a shielded output the owner can rediscover from `nk` alone.
 *
 * ⚠️ REWRITTEN FOR v3 (ceremony-2026-08-07). The previous implementation built
 * the output with a blinding it chose, sealed `(amount, blinding)` into a
 * 112-byte envelope, and passed it via `TransactOptions.encryptedNotes`. The v3
 * relay accepts a delivery envelope on a SHIELD-TO-SHIELD SEND ONLY
 * (`public_amount == 0`) and 400s anything else - so on this spend, which
 * releases funds (`public_amount < 0`), that envelope was rejected outright and
 * no carrier was written. The change would have been stranded.
 *
 * v3's mechanism for an output you own yourself is different and better: derive
 * the note's secrets from `nk` and a salt, then publish the salt in the
 * transaction's own chain note (`chainNoteViewingKeyNk` + `chainNoteSalt`). No
 * envelope, no extra bytes on the wire, and a cold `(rpc, programId, nk)` scan
 * can rebuild the note in spendable form. `createRecoverableDepositUtxo` builds
 * exactly that pair.
 *
 * The salt MUST reach `transact` as `options.chainNoteSalt` - a salt that never
 * lands in the note leaves the output as undiscoverable as before.
 */
async function createRecoverableOutput(params: {
  readonly amount: bigint;
  readonly nk: Uint8Array;
  readonly mint: PublicKey;
}): Promise<{ utxo: Utxo; noteSalt: bigint }> {
  const { amount, nk, mint } = params;
  return createRecoverableDepositUtxo(
    amount,
    nk,
    mint,
    randomDepositNoteSalt(),
  );
}

export type UnshieldFromStorePreflightReason =
  | 'no-shielded-balance'
  | 'insufficient-shielded-balance'
  | 'amount-below-fee'
  | 'pending-unshield-exists';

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

  assertCloakSdkConstants();
  const config = getCloakConfig();
  const programId = new PublicKey(config.programId);
  const mintKey = mint.toBase58();

  // Refuse to start a second spend over an unsettled one: the earlier
  // checkpoint's inputs may or may not be nullified on chain, and selecting
  // notes now could either double-spend them (guaranteed on-chain failure
  // after a full proving round-trip) or overwrite the checkpoint and lose
  // the record of which notes to reconcile. Mirrors `runPrivateWithdraw`'s
  // `pending-withdraw-exists` guard.
  if (await hasPendingCloakUnshield(store, walletAddress)) {
    throw new UnshieldFromStorePreflightError(
      'pending-unshield-exists',
      'A previous withdrawal from your private balance has not been reconciled yet - resolve it before starting a new one.',
    );
  }

  // The protocol fee is taken out of the amount released from the pool, so an
  // amount at or below the fee leaves the recipient nothing. Checked here as
  // well as in the UI because `unshieldFromStore` is callable directly.
  if (!isCloakAmountAboveFee(withdrawAmount, mint)) {
    throw new UnshieldFromStorePreflightError(
      'amount-below-fee',
      `The Cloak fee (${estimateCloakFee(withdrawAmount, mint)}) is at least as large as the amount being withdrawn (${withdrawAmount}) - the recipient would receive nothing. Withdraw a larger amount.`,
    );
  }

  const state = await loadNoteStore(store, walletAddress, keys.masterSeed);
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
  let cachedMerkleTree = await withRelayCacheRetry(() =>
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

  // Pre-spend checkpoint: persisted BEFORE the risky spend, so a crash
  // between here and the final note-store write leaves a recovery signal on
  // disk for `resolvePendingCloakUnshield` to settle (mirrors
  // `privateWithdraw.ts`'s pending-record pattern).
  await savePendingCloakUnshield(store, keys.masterSeed, {
    stage: 'spending',
    walletAddress,
    mint: mintKey,
    withdrawAmount: withdrawAmount.toString(),
    recipient: recipient.toBase58(),
    spentCommitments,
  });

  const transactOptions = buildTransactOptions({
    connection,
    programId,
    relayUrl: config.relayUrl,
  });
  // v3 discovery is keyed on `nk`, the incoming viewing base, not on the
  // Cloak keypair's public view key. It is deterministic from the UTXO spend
  // key, so it is re-derived per call and never persisted.
  const nk = getNkFromUtxoPrivateKey(keys.utxoKeypair.privateKey);

  // Manual reimplementation of `partialWithdraw()`'s body (consolidate down
  // to <=2 inputs, then spend with an optional change output) - see the
  // module doc comment above for why we can't just pass `encryptedNotes`
  // to `partialWithdraw()` itself. Every shielded output this produces
  // (intermediate consolidation merges AND the final change) is built with
  // a blinding we generate, so each one can carry a correct self-addressed
  // recoverable note on the very transaction that creates it.
  let utxos = [...selected];
  onProgress?.('withdrawing');
  while (utxos.length > 2) {
    onProgress?.('consolidating');
    utxos = [...utxos].sort((a, b) =>
      a.amount > b.amount ? 1 : a.amount < b.amount ? -1 : 0,
    );
    const [small1, small2, ...rest] = utxos;
    if (!small1 || !small2) {
      throw new Error(
        'Unexpected empty UTXO pair while consolidating notes for unshield.',
      );
    }
    const mergedAmount = small1.amount + small2.amount;
    const { utxo: mergedOutput, noteSalt } = await createRecoverableOutput({
      amount: mergedAmount,
      nk,
      mint,
    });
    const mergeResult: TransactResult = await transact(
      {
        inputUtxos: [small1, small2],
        outputUtxos: [mergedOutput],
        externalAmount: 0n,
      },
      {
        ...transactOptions,
        cachedMerkleTree,
        chainNoteViewingKeyNk: nk,
        chainNoteSalt: noteSalt,
        onProgress,
      },
    );
    cachedMerkleTree = mergeResult.merkleTree ?? cachedMerkleTree;
    const consolidatedUtxo = mergeResult.outputUtxos[0] ?? mergedOutput;
    if (
      mergeResult.commitmentIndices?.[0] !== undefined &&
      mergeResult.commitmentIndices[0] >= 0
    ) {
      consolidatedUtxo.index = mergeResult.commitmentIndices[0];
    }
    utxos = [consolidatedUtxo, ...rest];
  }

  const finalInputSum = utxos.reduce((sum, utxo) => sum + utxo.amount, 0n);
  if (finalInputSum < withdrawAmount) {
    throw new Error(
      `Insufficient funds: have ${finalInputSum.toString()}, need ${withdrawAmount.toString()}`,
    );
  }
  const change = finalInputSum - withdrawAmount;
  let outputUtxos: Utxo[] = [];
  let changeNoteSalt: bigint | undefined;
  if (change > 0n) {
    const built = await createRecoverableOutput({ amount: change, nk, mint });
    outputUtxos = [built.utxo];
    changeNoteSalt = built.noteSalt;
  }

  const result: TransactResult = await transact(
    {
      inputUtxos: utxos,
      outputUtxos,
      recipient,
      externalAmount: -withdrawAmount,
    },
    {
      ...transactOptions,
      cachedMerkleTree,
      // The change output is recoverable from `nk` + this salt via the
      // transaction's own chain note - see `createRecoverableOutput`. Omitted
      // when there is no change, so no salt is published for an output that
      // does not exist.
      chainNoteViewingKeyNk: nk,
      ...(changeNoteSalt !== undefined
        ? { chainNoteSalt: changeNoteSalt }
        : {}),
      onProgress,
    },
  );

  const changeUtxo = result.outputUtxos[0] ?? null;
  let changeAmount: bigint | null = null;
  let changeNote = null;
  if (changeUtxo && changeUtxo.amount > 0n) {
    const currentSlot = await connection.getSlot('confirmed');
    changeNote = await utxoToStoredNote(
      changeUtxo,
      'change',
      currentSlot,
      changeUtxo.index ?? null,
    );
    changeAmount = changeUtxo.amount;
  }

  // Replay onto the freshest persisted state rather than the snapshot loaded
  // before all the network work above - a concurrent scan may have added
  // notes in the meantime. See `mutateNoteStore`.
  await mutateNoteStore(store, walletAddress, keys.masterSeed, (latest) => {
    const spent = markSpent(latest, spentCommitments);
    return changeNote ? upsertNotes(spent, [changeNote]) : spent;
  });
  await clearPendingCloakUnshield(store, walletAddress);

  return {
    signature: result.signature,
    spentCommitments,
    changeAmount,
  };
}
