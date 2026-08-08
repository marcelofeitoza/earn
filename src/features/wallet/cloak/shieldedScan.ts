import {
  bigintToHex,
  computeUtxoCommitment,
  fetchCommitments,
  verifyUtxos,
  type Utxo,
} from '@cloak.dev/sdk';
import { type Connection, type PublicKey } from '@solana/web3.js';

import { type CloakKeys } from './keys';
import {
  commitmentHexOf,
  getLastScannedSlot,
  listUnspentNotes,
  loadNoteStore,
  markSpent,
  saveNoteStore,
  setLastScannedSlot,
  storedNoteToUtxo,
  upsertNotes,
  utxoToStoredNote,
  type NoteStorageBackend,
  type StoredCloakNote,
} from './noteStore';
import {
  decryptCompactNoteFromWire,
  extractCandidateBlobsFromInstructionData,
} from './sponsorShield';

/**
 * Incremental winner-side discovery: scans the shield-pool program's
 * transactions for compact recipient-directed blobs (`sponsorShield.ts`'s
 * wire format), trial-decrypts each with the winner's view key, and
 * reconciles tracked-unspent notes against on-chain nullifier state (a note
 * may have been spent from another device/session). Framework-free - takes
 * RPC/relay URLs + `CloakKeys` + a `NoteStorageBackend`, no `window`/React.
 *
 * NOT a genesis scan: `backfillFloorSlot` bounds a wallet's first-ever scan,
 * and every later call resumes from the persisted per-mint cursor
 * (`noteStore.ts`'s `cursorByMint`) instead of re-walking history.
 */

const DEFAULT_SIGNATURE_PAGE_SIZE = 1000;
const DEFAULT_MAX_SIGNATURES = 2000;

// ---- Pure helpers (unit-testable without RPC) --------------------------------

export interface SignatureEntry {
  readonly signature: string;
  readonly slot: number;
  readonly err: unknown;
}

export interface PartitionedSignaturePage {
  readonly candidates: readonly { signature: string; slot: number }[];
  readonly reachedFloor: boolean;
}

/**
 * Given one page of signatures (newest-first, as `getSignaturesForAddress`
 * returns) and the slot floor to scan down to, splits out the entries newer
 * than the floor (worth fetching + decrypting) and reports whether this
 * page's tail reached the floor (so the caller can stop paging).
 */
export function partitionSignaturePage(
  page: readonly SignatureEntry[],
  floorSlot: number,
): PartitionedSignaturePage {
  const candidates: { signature: string; slot: number }[] = [];
  let reachedFloor = false;
  for (const entry of page) {
    if (entry.slot <= floorSlot) {
      reachedFloor = true;
      break;
    }
    if (entry.err) continue;
    candidates.push({ signature: entry.signature, slot: entry.slot });
  }
  return { candidates, reachedFloor };
}

/**
 * Decides the cursor to persist after a scan pass. On a wallet's first-ever
 * scan (`currentCursorSlot === 0`), the effective floor is the caller-chosen
 * `backfillFloorSlot`, never genesis. The cursor only advances when the scan
 * actually `reachedFloor` - a budget-exhausted partial scan leaves the
 * cursor untouched so the next call retries the same window instead of
 * silently skipping unscanned history.
 */
export function nextCursorSlot(params: {
  readonly currentCursorSlot: number;
  readonly backfillFloorSlot: number;
  readonly newestObservedSlot: number | null;
  readonly reachedFloor: boolean;
}): number {
  const {
    currentCursorSlot,
    backfillFloorSlot,
    newestObservedSlot,
    reachedFloor,
  } = params;
  if (!reachedFloor || newestObservedSlot === null) return currentCursorSlot;
  return Math.max(currentCursorSlot, backfillFloorSlot, newestObservedSlot);
}

// ---- RPC-backed discovery -----------------------------------------------------

export interface ShieldedScanParams {
  readonly connection: Connection;
  readonly relayUrl: string;
  readonly programId: PublicKey;
  readonly mint: PublicKey;
  readonly keys: CloakKeys;
  readonly walletAddress: string;
  readonly store: NoteStorageBackend;
  /** Slot to start from on this wallet's first-ever scan. Never defaults to genesis. */
  readonly backfillFloorSlot: number;
  readonly maxSignatures?: number;
  readonly onProgress?: (scannedSignatures: number) => void;
}

export interface ShieldedScanResult {
  readonly newNotesFound: number;
  readonly notesReconciledSpent: number;
  readonly signaturesScanned: number;
  /** False if the signature budget was exhausted before reaching the floor. */
  readonly complete: boolean;
}

export async function scanForShieldedNotes(
  params: ShieldedScanParams,
): Promise<ShieldedScanResult> {
  const {
    connection,
    relayUrl,
    programId,
    mint,
    keys,
    walletAddress,
    store,
    backfillFloorSlot,
    onProgress,
  } = params;
  const maxSignatures = params.maxSignatures ?? DEFAULT_MAX_SIGNATURES;

  let state = await loadNoteStore(store, walletAddress, keys.masterSeed);
  const mintKey = mint.toBase58();
  const cursorSlot = getLastScannedSlot(state, mintKey);
  const floorSlot = cursorSlot > 0 ? cursorSlot : backfillFloorSlot;

  // Fetched once, up front, and used both to filter this pass's trial-decrypt
  // candidates (below) and to backfill/reconcile already-stored notes
  // (bottom of this function). A candidate is only accepted as belonging to
  // `mint` if its RECONSTRUCTED commitment actually appears in `mint`'s
  // synced commitment set - see the note-acceptance comment below for why
  // this check is load-bearing, not just an optimization.
  const mintCommitmentEntries = await fetchCommitments(relayUrl, { mint });
  const indexByCommitment = new Map(
    mintCommitmentEntries.map((entry) => [
      entry.commitment.toLowerCase(),
      entry.index,
    ]),
  );

  const known = new Set(state.notes.map((note) => note.commitment));
  const discovered: StoredCloakNote[] = [];
  let scannedCount = 0;
  let newestObservedSlot: number | null = null;
  let reachedFloor = false;
  let before: string | undefined;

  while (scannedCount < maxSignatures) {
    const pageLimit = Math.min(
      DEFAULT_SIGNATURE_PAGE_SIZE,
      maxSignatures - scannedCount,
    );
    const page = await connection.getSignaturesForAddress(
      programId,
      { limit: pageLimit, before },
      'confirmed',
    );
    if (page.length === 0) {
      reachedFloor = true;
      break;
    }
    if (newestObservedSlot === null) {
      newestObservedSlot = page[0]?.slot ?? null;
    }

    const { candidates, reachedFloor: pageReachedFloor } =
      partitionSignaturePage(
        page.map((entry) => ({
          signature: entry.signature,
          slot: entry.slot,
          err: entry.err,
        })),
        floorSlot,
      );

    for (const candidate of candidates) {
      scannedCount += 1;
      const tx = await connection.getTransaction(candidate.signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });
      if (!tx) continue;
      for (const ix of tx.transaction.message.compiledInstructions) {
        for (const wire of extractCandidateBlobsFromInstructionData(ix.data)) {
          const decrypted = decryptCompactNoteFromWire(
            wire,
            keys.cloakKeyPair.view.vk_secret,
          );
          if (!decrypted) continue;

          const candidateUtxo: Utxo = {
            amount: decrypted.amount,
            keypair: keys.utxoKeypair,
            blinding: decrypted.blinding,
            mintAddress: mint,
          };
          candidateUtxo.commitment = await computeUtxoCommitment(candidateUtxo);
          const commitmentHex = bigintToHex(candidateUtxo.commitment);
          if (known.has(commitmentHex)) continue;

          // Decrypt-success alone does NOT prove this blob is a `mint`
          // deposit: the compact-note wire format is recipient-keyed, not
          // mint-tagged, so a blob encrypted for this winner's pvk from a
          // DIFFERENT mint's deposit tx (e.g. a USDC deposit, when this call
          // is scanning for SOL) decrypts successfully too - `decrypted`
          // would just be that other deposit's real (amount, blinding).
          // Recomputing the commitment against the wrong `mint` produces a
          // value that is astronomically unlikely to be the real on-chain
          // commitment for THIS mint's pool, so requiring it to actually
          // appear in `mint`'s synced commitment set is what rejects the
          // cross-mint false positive (a same-recipient, different-mint
          // deposit landing in the same scanned signature window is exactly
          // the scenario a multi-asset winner hits every time - this is not
          // an edge case). A same-mint note not yet visible here (relay
          // sync lag) is correctly excluded too and is expected to appear
          // once synced; genuinely losing the note this way would require
          // sync lag to outlast this call reaching the scan floor and
          // advancing the cursor past it, no worse than the existing
          // relay-lag assumption `resolveUtxoLeafIndex`/`withRelayCacheRetry`
          // already make elsewhere in this feature for the same reason.
          const resolvedIndex = indexByCommitment.get(commitmentHex);
          if (resolvedIndex === undefined) continue;

          known.add(commitmentHex);
          discovered.push(
            await utxoToStoredNote(
              candidateUtxo,
              'sponsor',
              candidate.slot,
              resolvedIndex,
            ),
          );
        }
      }
    }
    onProgress?.(scannedCount);

    if (pageReachedFloor) {
      reachedFloor = true;
      break;
    }
    before = page[page.length - 1]?.signature;
    if (!before) {
      reachedFloor = true;
      break;
    }
  }

  state = upsertNotes(state, discovered);

  // ---- Leaf-index backfill + nullifier reconciliation for this mint --------
  //
  // Best-effort only: a note whose leaf index can't be resolved here (relay
  // hasn't synced it yet) simply stays `leafIndex: null` and is skipped from
  // this pass's nullifier check - `unshieldFromStore.ts` always re-resolves
  // the authoritative index from a fresh relay tree at spend time, so this
  // never blocks spending, only this pass's "already spent elsewhere?" check.
  //
  // Reuses `indexByCommitment` fetched up front (this pass's own newly
  // -discovered notes already got their leaf index there - see the
  // note-acceptance comment above); this only needs to backfill notes
  // discovered on a PRIOR call that were still unsynced back then.
  const unspentForMint = listUnspentNotes(state, mintKey);
  let notesReconciledSpent = 0;
  if (unspentForMint.length > 0) {
    const resolvedByCommitment = new Map<string, StoredCloakNote>();
    for (const note of unspentForMint) {
      if (note.leafIndex !== null) continue;
      const resolvedIndex = indexByCommitment.get(
        note.commitment.toLowerCase(),
      );
      if (resolvedIndex !== undefined) {
        resolvedByCommitment.set(note.commitment, {
          ...note,
          leafIndex: resolvedIndex,
        });
      }
    }
    if (resolvedByCommitment.size > 0) {
      state = {
        ...state,
        notes: state.notes.map(
          (note) => resolvedByCommitment.get(note.commitment) ?? note,
        ),
      };
    }

    const checkable = listUnspentNotes(state, mintKey).filter(
      (note): note is StoredCloakNote & { leafIndex: number } =>
        note.leafIndex !== null,
    );
    if (checkable.length > 0) {
      const utxos = checkable.map((note) =>
        storedNoteToUtxo(note, keys.utxoKeypair),
      );
      const { spent } = await verifyUtxos(utxos, connection, programId);
      if (spent.length > 0) {
        const spentCommitments = spent.map((utxo) => commitmentHexOf(utxo));
        state = markSpent(state, spentCommitments);
        notesReconciledSpent = spentCommitments.length;
      }
    }
  }

  if (reachedFloor) {
    const newCursor = nextCursorSlot({
      currentCursorSlot: cursorSlot,
      backfillFloorSlot,
      newestObservedSlot,
      reachedFloor,
    });
    state = setLastScannedSlot(state, mintKey, newCursor);
  }

  await saveNoteStore(store, walletAddress, keys.masterSeed, state);

  return {
    newNotesFound: discovered.length,
    notesReconciledSpent,
    signaturesScanned: scannedCount,
    complete: reachedFloor,
  };
}
