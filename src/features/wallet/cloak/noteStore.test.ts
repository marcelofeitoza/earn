import { describe, expect, it } from 'vitest';

import {
  getLastScannedSlot,
  listUnspentNotes,
  loadNoteStore,
  markSpent,
  mutateNoteStore,
  saveNoteStore,
  setLastScannedSlot,
  setLeafIndices,
  upsertNotes,
  type NoteStorageBackend,
  type NoteStoreState,
  type StoredCloakNote,
} from './noteStore';
import {
  computeAllShieldedBalances,
  computeShieldedBalance,
} from './shieldedBalance';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';

function note(overrides: Partial<StoredCloakNote> = {}): StoredCloakNote {
  return {
    commitment: 'aa'.repeat(32),
    amount: '1000',
    blinding: 'bb'.repeat(32),
    mintAddress: USDC,
    leafIndex: 0,
    status: 'unspent',
    source: 'sponsor',
    firstSeenSlot: 100,
    ...overrides,
  };
}

const empty: NoteStoreState = { notes: [], cursorByMint: {} };

function memoryBackend(): NoteStorageBackend & { size: () => number } {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
    size: () => map.size,
  };
}

describe('upsertNotes', () => {
  it('adds new notes and de-duplicates by commitment', () => {
    const a = note({ commitment: '01'.repeat(32) });
    const b = note({ commitment: '02'.repeat(32) });
    const once = upsertNotes(empty, [a, b]);
    expect(once.notes).toHaveLength(2);
    expect(upsertNotes(once, [a]).notes).toHaveLength(2);
  });

  it('returns the identical object when nothing changes', () => {
    // Referential stability matters: `useShieldedBalance` recomputes balances
    // from this state, and a new object every scan would churn React state
    // even when nothing was discovered.
    const state = upsertNotes(empty, [note()]);
    expect(upsertNotes(state, [note()])).toBe(state);
    expect(upsertNotes(state, [])).toBe(state);
  });

  it('does not resurrect a spent note with the same commitment', () => {
    // A rediscovered-from-chain note must not undo local nullifier
    // reconciliation, or a scan after an unshield would double-count it.
    const spent = markSpent(upsertNotes(empty, [note()]), [note().commitment]);
    const after = upsertNotes(spent, [note()]);
    expect(after.notes).toHaveLength(1);
    expect(after.notes[0]?.status).toBe('spent');
  });
});

describe('markSpent', () => {
  it('flips only matching unspent notes', () => {
    const a = note({ commitment: '01'.repeat(32) });
    const b = note({ commitment: '02'.repeat(32) });
    const state = markSpent(upsertNotes(empty, [a, b]), [a.commitment]);
    expect(state.notes.find((n) => n.commitment === a.commitment)?.status).toBe(
      'spent',
    );
    expect(state.notes.find((n) => n.commitment === b.commitment)?.status).toBe(
      'unspent',
    );
  });

  it('matches case-insensitively', () => {
    // Commitments arrive from the relay (`fetchCommitments`) and from local
    // `bigintToHex`; nothing guarantees the two agree on case.
    const state = upsertNotes(empty, [note({ commitment: 'ab'.repeat(32) })]);
    expect(markSpent(state, ['AB'.repeat(32)]).notes[0]?.status).toBe('spent');
  });

  it('is a no-op for unknown or empty commitments', () => {
    const state = upsertNotes(empty, [note()]);
    expect(markSpent(state, [])).toBe(state);
    expect(markSpent(state, ['ff'.repeat(32)])).toBe(state);
  });
});

describe('setLeafIndices', () => {
  it('fills only unresolved indices and leaves resolved ones alone', () => {
    const unresolved = note({ commitment: '01'.repeat(32), leafIndex: null });
    const resolved = note({ commitment: '02'.repeat(32), leafIndex: 7 });
    const state = upsertNotes(empty, [unresolved, resolved]);
    const next = setLeafIndices(
      state,
      new Map([
        ['01'.repeat(32), 3],
        ['02'.repeat(32), 99],
      ]),
    );
    expect(next.notes[0]?.leafIndex).toBe(3);
    expect(next.notes[1]?.leafIndex).toBe(7);
  });

  it('returns the identical object when there is nothing to fill', () => {
    const state = upsertNotes(empty, [note({ leafIndex: 1 })]);
    expect(setLeafIndices(state, new Map())).toBe(state);
    expect(setLeafIndices(state, new Map([['ff'.repeat(32), 1]]))).toBe(state);
  });
});

describe('cursors', () => {
  it('defaults to 0 and round-trips per mint', () => {
    expect(getLastScannedSlot(empty, USDC)).toBe(0);
    const state = setLastScannedSlot(empty, USDC, 500);
    expect(getLastScannedSlot(state, USDC)).toBe(500);
    expect(getLastScannedSlot(state, WSOL)).toBe(0);
  });
});

describe('balances', () => {
  it('sums unspent notes per mint and ignores spent ones', () => {
    const state = markSpent(
      upsertNotes(empty, [
        note({ commitment: '01'.repeat(32), amount: '100' }),
        note({ commitment: '02'.repeat(32), amount: '250' }),
        note({ commitment: '03'.repeat(32), amount: '999' }),
        note({ commitment: '04'.repeat(32), amount: '7', mintAddress: WSOL }),
      ]),
      ['03'.repeat(32)],
    );

    expect(computeShieldedBalance(state, USDC)).toBe(350n);
    expect(computeShieldedBalance(state, WSOL)).toBe(7n);
    expect(computeShieldedBalance(state, 'unknown-mint')).toBe(0n);
    expect(listUnspentNotes(state, USDC)).toHaveLength(2);

    const all = computeAllShieldedBalances(state);
    expect(all.find((b) => b.mintAddress === USDC)).toEqual({
      mintAddress: USDC,
      amount: 350n,
      noteCount: 2,
    });
    // A fully-spent mint must not appear as a zero-balance row.
    expect(all.every((b) => b.amount > 0n || b.noteCount > 0)).toBe(true);
  });

  it('handles amounts beyond Number.MAX_SAFE_INTEGER exactly', () => {
    const big = (2n ** 63n).toString();
    const state = upsertNotes(empty, [note({ amount: big })]);
    expect(computeShieldedBalance(state, USDC)).toBe(2n ** 63n);
  });
});

describe('mutateNoteStore', () => {
  const seed = new Uint8Array(32).fill(7);

  it('applies the change onto the freshest persisted state, not a stale snapshot', async () => {
    // This is the whole point of the helper: a scan holds a snapshot across
    // seconds of network work while an unshield marks notes spent. Saving the
    // snapshot would resurrect them.
    const backend = memoryBackend();
    const wallet = 'WalletAddress111';
    const scanned = note({ commitment: '01'.repeat(32) });
    const spentByOther = note({ commitment: '02'.repeat(32) });

    await saveNoteStore(backend, wallet, seed, empty);
    const staleSnapshot = await loadNoteStore(backend, wallet, seed);

    // Another writer lands while the caller still holds `staleSnapshot`.
    await saveNoteStore(
      backend,
      wallet,
      seed,
      markSpent(upsertNotes(empty, [spentByOther]), [spentByOther.commitment]),
    );

    expect(staleSnapshot.notes).toHaveLength(0);
    const merged = await mutateNoteStore(backend, wallet, seed, (latest) =>
      upsertNotes(latest, [scanned]),
    );

    expect(merged.notes).toHaveLength(2);
    expect(
      merged.notes.find((n) => n.commitment === spentByOther.commitment)
        ?.status,
    ).toBe('spent');
  });

  it('encrypts at rest - the raw stored value never contains the plaintext', async () => {
    const backend = memoryBackend();
    const wallet = 'WalletAddress111';
    await saveNoteStore(backend, wallet, seed, upsertNotes(empty, [note()]));
    const raw = await backend.get(`cloak:notes:${wallet}`);
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('bb'.repeat(32));
    expect(raw).not.toContain('unspent');
  });

  it('cannot be read with a different wallet seed', async () => {
    const backend = memoryBackend();
    const wallet = 'WalletAddress111';
    await saveNoteStore(backend, wallet, seed, upsertNotes(empty, [note()]));
    const otherSeed = new Uint8Array(32).fill(9);
    await expect(loadNoteStore(backend, wallet, otherSeed)).rejects.toThrow();
  });

  it('treats an unwritten store as empty rather than an error', async () => {
    const backend = memoryBackend();
    await expect(loadNoteStore(backend, 'nobody', seed)).resolves.toEqual({
      notes: [],
      cursorByMint: {},
    });
  });
});
