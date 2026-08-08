'use client';

import { type Connection, PublicKey } from '@solana/web3.js';
import posthog from 'posthog-js';
import { useCallback, useMemo, useRef, useState } from 'react';

import {
  CLOAK_SUPPORTED_MINTS,
  getCloakConfig,
  SHIELDED_SCAN_BACKFILL_SLOTS,
} from './config';
import { deriveCloakKeys } from './keys';
import {
  createLocalStorageNoteStorageBackend,
  loadNoteStore,
} from './noteStore';
import {
  computeAllShieldedBalances,
  type ShieldedMintBalance,
} from './shieldedBalance';
import { scanForShieldedNotes } from './shieldedScan';
import { useCloakSigner } from './signerContext';

/**
 * React glue for the winner-side shielded balance: incrementally scans every
 * Cloak-supported mint (`shieldedScan.ts`, bounded to
 * `SHIELDED_SCAN_BACKFILL_SLOTS` on a wallet's first-ever scan, resuming from
 * the persisted per-mint cursor on every later call) into a
 * `localStorage`-backed note store, then sums unspent notes per mint
 * (`shieldedBalance.ts`). Mirrors `useCloakWithdraw.ts`'s shape - an explicit
 * `refresh()` the caller invokes (e.g. on drawer open, or a manual refresh
 * click), not an auto-running effect, so this hook never itself decides when
 * a signature prompt / RPC burst is appropriate.
 */

export interface UseShieldedBalanceResult {
  readonly balances: readonly ShieldedMintBalance[];
  readonly isScanning: boolean;
  readonly error: Error | null;
  refresh: () => Promise<void>;
}

export function useShieldedBalance(
  connection: Connection,
): UseShieldedBalanceResult {
  const signer = useCloakSigner();
  const store = useMemo(() => createLocalStorageNoteStorageBackend(), []);
  const [balances, setBalances] = useState<readonly ShieldedMintBalance[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!signer || inFlightRef.current) return;
    inFlightRef.current = true;
    setIsScanning(true);
    setError(null);
    try {
      const config = getCloakConfig();
      const programId = new PublicKey(config.programId);
      const walletAddress = signer.publicKey.toBase58();
      const keys = await deriveCloakKeys(signer.signMessage);

      const currentSlot = await connection.getSlot('confirmed');
      const backfillFloorSlot = Math.max(
        0,
        currentSlot - SHIELDED_SCAN_BACKFILL_SLOTS,
      );

      for (const mint of CLOAK_SUPPORTED_MINTS) {
        await scanForShieldedNotes({
          connection,
          relayUrl: config.relayUrl,
          programId,
          mint,
          keys,
          walletAddress,
          store,
          backfillFloorSlot,
        });
      }

      const state = await loadNoteStore(store, walletAddress, keys.masterSeed);
      setBalances(computeAllShieldedBalances(state));
      posthog.capture('private balance scan_wallet drawer');
    } catch (caught) {
      const scanError =
        caught instanceof Error ? caught : new Error(String(caught));
      setError(scanError);
      posthog.capture('private balance scan failed_wallet drawer');
    } finally {
      inFlightRef.current = false;
      setIsScanning(false);
    }
  }, [signer, connection, store]);

  return { balances, isScanning, error, refresh };
}
