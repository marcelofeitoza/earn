import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';

/**
 * Device-local encrypted store of the winner-side shielded notes discovered
 * by `shieldedScan.ts`, plus the per-mint scan cursor. Framework-free (no
 * `window`/React) - a Node driver and the browser app both inject their own
 * `NoteStorageBackend` (file/memory vs `localStorage`), same pattern as
 * `privateWithdraw.ts`'s `PendingStore`.
 *
 * ⚠️ Like `config.ts`, this module MUST NOT import `@cloak.dev/sdk`: it is
 * reachable from `shieldedBalance.ts` -> `useShieldedBalance` -> the always
 * -mounted `WalletDrawer`, so an SDK import here would defeat the lazy
 * loading that keeps the proving stack out of every page's bundle. The
 * SDK-coupled half (converting between a stored note and a spendable `Utxo`)
 * lives in `noteCodec.ts`, which only the SDK-loading paths import.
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
  /**
   * `Date.now()` of the last completed scan pass, used by
   * `useShieldedBalance` to throttle automatic (drawer-open) rescans.
   * Absent on stores written before this field existed.
   */
  readonly lastScanAtMs?: number;
}

function storeKey(walletAddress: string): string {
  return `cloak:notes:${walletAddress}`;
}

function emptyNoteStoreState(): NoteStoreState {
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

/**
 * Read-modify-write against the freshest persisted state.
 *
 * `scanForShieldedNotes` and `unshieldFromStore` both hold a `NoteStoreState`
 * across seconds-to-minutes of network work and then save it. Saving the
 * stale in-memory copy would silently drop whatever the other one persisted
 * in the meantime (a scan finishing mid-unshield would resurrect notes the
 * unshield just marked spent, and vice versa). Re-reading immediately before
 * the write and replaying the caller's change onto it shrinks that window to
 * one storage round-trip. `localStorage` is synchronous and single-threaded
 * per tab, so within a tab this closes the race entirely; across tabs it
 * narrows it to microseconds.
 */
export async function mutateNoteStore(
  backend: NoteStorageBackend,
  walletAddress: string,
  masterSeed: Uint8Array,
  apply: (latest: NoteStoreState) => NoteStoreState,
): Promise<NoteStoreState> {
  const latest = await loadNoteStore(backend, walletAddress, masterSeed);
  const next = apply(latest);
  await saveNoteStore(backend, walletAddress, masterSeed, next);
  return next;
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

/** Fills in previously-unresolved leaf indices. Pure - does not persist. */
export function setLeafIndices(
  state: NoteStoreState,
  indexByCommitment: ReadonlyMap<string, number>,
): NoteStoreState {
  if (indexByCommitment.size === 0) return state;
  let changed = false;
  const notes = state.notes.map((note) => {
    if (note.leafIndex !== null) return note;
    const resolved = indexByCommitment.get(note.commitment.toLowerCase());
    if (resolved === undefined) return note;
    changed = true;
    return { ...note, leafIndex: resolved };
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
 * `localStorage`-backed `NoteStorageBackend` for the browser app - parity
 * with `pendingFlags.ts`'s `PendingStore` localStorage helper. SSR-safe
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
