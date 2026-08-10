import {
  buildMerkleTreeFromRelay,
  computeUtxoCommitment,
  hexToBytes,
  randomFieldElement,
  selectUtxos,
  transact,
  type TransactResult,
  type Utxo,
  type UtxoKeypair,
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
import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';
import {
  buildTransactOptions,
  resolveUtxoLeafIndex,
  withRelayCacheRetry,
} from './privateWithdraw';
import { encryptCompactNoteForRecipient } from './sponsorShield';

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
 *    consumed. It's cleared only after `saveNoteStore` below succeeds, so
 *    its mere presence is a resume/crash signal a UI can surface, and the
 *    input-note bookkeeping (which notes were about to be marked spent)
 *    survives a crash independent of whether the local note store itself
 *    got updated.
 *
 * 2. The change UTXO is made CHAIN-RECOVERABLE: unlike `partialWithdraw()`
 *    (which we deliberately do NOT call here - see below), this module
 *    builds the change UTXO itself with a blinding it knows ahead of the
 *    spend, encrypts `(amount, blinding)` to the winner's OWN public view
 *    key using `sponsorShield.ts`'s compact wire codec, and embeds it via
 *    `TransactOptions.encryptedNotes` on the SAME transaction as the spend.
 *    A crash between the spend confirming and `saveNoteStore` below no
 *    longer strands the change: the winner's normal incremental scan
 *    (`shieldedScan.ts`, unmodified - it already trial-decrypts every
 *    chain-notes blob with the winner's view key and accepts any candidate
 *    whose recomputed commitment matches a real synced commitment for the
 *    mint) rediscovers it from chain, seed-only, on the next call.
 *
 *    Why not just pass `encryptedNotes` to `partialWithdraw()`: it always
 *    builds its own change UTXO internally via the SDK's `createUtxo()`,
 *    which draws a fresh, uninspectable random blinding
 *    (`randomFieldElement()`) - there is no way to learn that blinding
 *    before the call returns (i.e. before the tx is already submitted), so
 *    an `encryptedNotes` blob prepared beforehand could never be guaranteed
 *    to match the actual on-chain output. Deriving the blinding
 *    deterministically from the seed would have the same problem: the SDK
 *    still generates its own random one internally, so a deterministic
 *    value we compute can't be forced onto `partialWithdraw()`'s output
 *    either. The only way to *know* the blinding before broadcast - and
 *    thus be able to correctly encrypt it in the same transaction - is to
 *    build the change UTXO ourselves and call `transact()` directly, which
 *    is exactly what `partialWithdraw()` does under the hood (down to
 *    reusing its own >2-input consolidation loop below), so this is not a
 *    new code path, just the same one with the change UTXO's construction
 *    pulled up a level so its blinding is known before broadcast.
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

function pendingUnshieldStoreKey(walletAddress: string): string {
  return `cloak:pending-unshield:${walletAddress}`;
}

/**
 * Cheap existence check that does NOT decrypt the record (no `masterSeed`
 * needed) - safe to call anywhere a resume-banner condition needs a
 * boolean, matching `privateWithdraw.ts`'s `hasPendingCloakWithdraw`.
 */
export async function hasPendingCloakUnshield(
  store: NoteStorageBackend,
  walletAddress: string,
): Promise<boolean> {
  const raw = await store.get(pendingUnshieldStoreKey(walletAddress));
  return raw !== null;
}

export async function getPendingCloakUnshield(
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

// ---- Self-addressed, chain-recoverable output construction ------------------

/**
 * Builds a shielded output UTXO owned by `keypair` with a blinding WE
 * generate (so it's known before broadcast), plus the same 112-byte compact
 * wire blob `sponsorShield.ts` uses for sponsor->winner notes - here
 * encrypted to the owner's OWN public view key instead of a third party's.
 * Passing the returned `encryptedNoteBase64` as `TransactOptions.encryptedNotes`
 * embeds it on-chain in the same transaction that creates the output, so
 * `shieldedScan.ts`'s unmodified discovery path can find it later.
 */
async function createSelfAddressedOutput(params: {
  readonly amount: bigint;
  readonly keypair: UtxoKeypair;
  readonly mint: PublicKey;
  readonly ownPvk: Uint8Array;
}): Promise<{ utxo: Utxo; encryptedNoteBase64: string }> {
  const { amount, keypair, mint, ownPvk } = params;
  const blinding = randomFieldElement();
  const utxo: Utxo = { amount, keypair, blinding, mintAddress: mint };
  utxo.commitment = await computeUtxoCommitment(utxo);
  const wire = encryptCompactNoteForRecipient(amount, blinding, ownPvk);
  return {
    utxo,
    encryptedNoteBase64: Buffer.from(wire).toString('base64'),
  };
}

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
  // between here and the final `saveNoteStore` leaves a resume/recovery
  // signal on disk (mirrors `privateWithdraw.ts`'s pending-record pattern).
  // Cleared only after `saveNoteStore` below succeeds.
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
  const ownPvk = hexToBytes(keys.cloakKeyPair.view.pvk_hex);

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
    const { utxo: mergedOutput, encryptedNoteBase64 } =
      await createSelfAddressedOutput({
        amount: mergedAmount,
        keypair: keys.utxoKeypair,
        mint,
        ownPvk,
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
        encryptedNotes: [encryptedNoteBase64],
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
  let encryptedNotes: string[] | undefined;
  if (change > 0n) {
    const built = await createSelfAddressedOutput({
      amount: change,
      keypair: keys.utxoKeypair,
      mint,
      ownPvk,
    });
    outputUtxos = [built.utxo];
    encryptedNotes = [built.encryptedNoteBase64];
  }

  const result: TransactResult = await transact(
    {
      inputUtxos: utxos,
      outputUtxos,
      recipient,
      externalAmount: -withdrawAmount,
    },
    { ...transactOptions, cachedMerkleTree, encryptedNotes, onProgress },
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
  await clearPendingCloakUnshield(store, walletAddress);

  return {
    signature: result.signature,
    spentCommitments,
    changeAmount,
  };
}
