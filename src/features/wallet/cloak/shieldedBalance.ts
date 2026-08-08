import { listUnspentNotes, type NoteStoreState } from './noteStore';

/**
 * Pure balance math over a `NoteStoreState` - no RPC, no storage I/O.
 * Framework-free.
 */

export interface ShieldedMintBalance {
  readonly mintAddress: string;
  readonly amount: bigint;
  readonly noteCount: number;
}

/** Sum of unspent note amounts for one mint. */
export function computeShieldedBalance(
  state: NoteStoreState,
  mintBase58: string,
): bigint {
  return listUnspentNotes(state, mintBase58).reduce(
    (sum, note) => sum + BigInt(note.amount),
    0n,
  );
}

/** Per-mint unspent balances across every mint the store has notes for. */
export function computeAllShieldedBalances(
  state: NoteStoreState,
): readonly ShieldedMintBalance[] {
  const byMint = new Map<string, { amount: bigint; noteCount: number }>();
  for (const note of state.notes) {
    if (note.status !== 'unspent') continue;
    const existing = byMint.get(note.mintAddress) ?? {
      amount: 0n,
      noteCount: 0,
    };
    byMint.set(note.mintAddress, {
      amount: existing.amount + BigInt(note.amount),
      noteCount: existing.noteCount + 1,
    });
  }
  return Array.from(byMint.entries()).map(([mintAddress, totals]) => ({
    mintAddress,
    amount: totals.amount,
    noteCount: totals.noteCount,
  }));
}
