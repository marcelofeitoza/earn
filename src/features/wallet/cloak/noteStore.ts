import {
  bigintToHex,
  computeUtxoCommitment,
  hexToBigint,
  type Utxo,
  type UtxoKeypair,
} from '@cloak.dev/sdk';
import { PublicKey } from '@solana/web3.js';

import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';

/**
 * Device-local encrypted store of the winner-side shielded notes discovered
 * by `shieldedScan.ts`, plus the per-mint scan cursor. Framework-free (no
 * `window`/React) - a Node driver and the browser app both inject their own
 * `NoteStorageBackend` (file/memory vs `localStorage`), same pattern as
 * `privateWithdraw.ts`'s `PendingStore`.
 *
 * Encryption reuses `pendingCrypto.ts`'s AES-256-GCM/HKDF-from-seed scheme
 * as-is (same `encryptPendingRecord`/`decryptPendingRecord` calls, same
 * domain-separated key derived from the wallet's `SIGN_IN_MESSAGE`
 * signature) rather than deriving a second key under a new HKDF `info` -
 * AES-GCM with a fresh random IV per encryption stays secure when the same
 * key encrypts multiple unrelated plaintext categories, so this reuse costs
 * nothing security-wise while avoiding a second crypto implementation to
 * maintain.
 */

export interface NoteStorageBackend {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
  remove(key: string): void | Promise<void>;
}

export type StoredNoteStatus = 'unspent' | 'spent';
export type StoredNoteSource = 'sponsor' | 'change';

/**
 * One discovered/owned shielded note. Deliberately does NOT store the UTXO
 * private key - the winner's `utxoKeypair` is deterministic from their spend
 * key (`deriveUtxoKeypairFromSpendKey`), so every note owned by one wallet
 * shares the same keypair, re-derived fresh each session via `keys.ts`
 * rather than persisted per-note.
 */
export interface StoredCloakNote {
  /** Commitment hash, hex (`bigintToHex`, 64 chars, no `0x` prefix). */
  readonly commitment: string;
  /** Amount in the mint's smallest unit, as a decimal bigint string. */
  readonly amount: string;
  /** Blinding factor, hex (`bigintToHex`). */
  readonly blinding: string;
  /** Token mint, base58. */
  readonly mintAddress: string;
  /**
   * Best-effort Merkle leaf index as of discovery/creation time. NOT
   * authoritative for spending - `unshieldFromStore.ts` always re-resolves
   * the true index against a freshly-synced relay tree right before a
   * spend (`privateWithdraw.ts`'s `resolveUtxoLeafIndex`), the same way
   * `resumePrivateWithdraw` already does for a reconstructed note.
   */
  readonly leafIndex: number | null;
  readonly status: StoredNoteStatus;
  /** `'sponsor'` = discovered via chain-scan; `'change'` = our own spend's change output. */
  readonly source: StoredNoteSource;
  readonly firstSeenSlot: number;
}

export interface NoteStoreState {
  readonly notes: readonly StoredCloakNote[];
  /** Last fully-scanned slot per mint (base58 key). 0 = never scanned. */
  readonly cursorByMint: Readonly<Record<string, number>>;
}

function storeKey(walletAddress: string): string {
  return `cloak:notes:${walletAddress}`;
}

export function emptyNoteStoreState(): NoteStoreState {
  return { notes: [], cursorByMint: {} };
}

/** Returns an empty state (not `null`) when nothing has been stored yet. */
export async function loadNoteStore(
  backend: NoteStorageBackend,
  walletAddress: string,
  masterSeed: Uint8Array,
): Promise<NoteStoreState> {
  const raw = await backend.get(storeKey(walletAddress));
  if (!raw) return emptyNoteStoreState();
  const plaintext = await decryptPendingRecord(masterSeed, raw);
  return JSON.parse(plaintext) as NoteStoreState;
}

export async function saveNoteStore(
  backend: NoteStorageBackend,
  walletAddress: string,
  masterSeed: Uint8Array,
  state: NoteStoreState,
): Promise<void> {
  const encrypted = await encryptPendingRecord(
    masterSeed,
    JSON.stringify(state),
  );
  await backend.set(storeKey(walletAddress), encrypted);
}

/** Adds notes not already present (by commitment). Pure - does not persist. */
export function upsertNotes(
  state: NoteStoreState,
  notes: readonly StoredCloakNote[],
): NoteStoreState {
  if (notes.length === 0) return state;
  const known = new Set(state.notes.map((note) => note.commitment));
  const additions = notes.filter((note) => !known.has(note.commitment));
  if (additions.length === 0) return state;
  return { ...state, notes: [...state.notes, ...additions] };
}

/** Flips matching unspent notes to `'spent'`. Pure - does not persist. */
export function markSpent(
  state: NoteStoreState,
  commitments: readonly string[],
): NoteStoreState {
  if (commitments.length === 0) return state;
  const spentSet = new Set(commitments.map((c) => c.toLowerCase()));
  let changed = false;
  const notes = state.notes.map((note) => {
    if (
      note.status === 'unspent' &&
      spentSet.has(note.commitment.toLowerCase())
    ) {
      changed = true;
      return { ...note, status: 'spent' as const };
    }
    return note;
  });
  return changed ? { ...state, notes } : state;
}

export function getLastScannedSlot(
  state: NoteStoreState,
  mintBase58: string,
): number {
  return state.cursorByMint[mintBase58] ?? 0;
}

/** Pure - does not persist. */
export function setLastScannedSlot(
  state: NoteStoreState,
  mintBase58: string,
  slot: number,
): NoteStoreState {
  return {
    ...state,
    cursorByMint: { ...state.cursorByMint, [mintBase58]: slot },
  };
}

export function listUnspentNotes(
  state: NoteStoreState,
  mintBase58: string,
): readonly StoredCloakNote[] {
  return state.notes.filter(
    (note) => note.status === 'unspent' && note.mintAddress === mintBase58,
  );
}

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

/**
 * In-memory `NoteStorageBackend`, for a Node driver or a test/unit-check
 * script - no persistence beyond the process lifetime.
 */
export function createMemoryNoteStorageBackend(): NoteStorageBackend {
  const memory = new Map<string, string>();
  return {
    get: (key) => memory.get(key) ?? null,
    set: (key, value) => {
      memory.set(key, value);
    },
    remove: (key) => {
      memory.delete(key);
    },
  };
}

/**
 * `localStorage`-backed `NoteStorageBackend` for the browser app - parity
 * with `privateWithdraw.ts`'s `PendingStore` localStorage helper. SSR-safe
 * (no-op reads/writes when `window` is unavailable, matching that same
 * helper's guard).
 */
export function createLocalStorageNoteStorageBackend(): NoteStorageBackend {
  return {
    get: (key) =>
      typeof window === 'undefined' ? null : window.localStorage.getItem(key),
    set: (key, value) => {
      if (typeof window !== 'undefined')
        window.localStorage.setItem(key, value);
    },
    remove: (key) => {
      if (typeof window !== 'undefined') window.localStorage.removeItem(key);
    },
  };
}
