'use client';

import { type Connection, PublicKey } from '@solana/web3.js';
import posthog from 'posthog-js';
import { useCallback, useMemo, useRef, useState } from 'react';

import {
  CLOAK_SUPPORTED_MINTS,
  getCloakConfig,
  isCloakPrivateBalanceEnabled,
  SHIELDED_SCAN_THROTTLE_MS,
} from './config';
import {
  createLocalStorageNoteStorageBackend,
  loadNoteStore,
} from './noteStore';
import {
  computeAllShieldedBalances,
  type ShieldedMintBalance,
} from './shieldedBalance';
import { useCloakSigner } from './signerContext';

/**
 * React glue for the winner-side shielded balance.
 *
 * Cache-first by design, because a scan is expensive and a read is not.
 * `refresh()` always publishes the locally-stored balance FIRST (decrypting
 * the note store, zero RPC calls), and only then runs the incremental chain
 * scan (`shieldedScan.ts`, a sweep of the v3 recipient-delivery registry) before
 * re-reading the store.
 *
 * `refresh({ auto: true })` additionally honours `SHIELDED_SCAN_THROTTLE_MS`
 * and skips the scan entirely if a recent one already ran, so re-opening the
 * drawer does not re-trigger a multi-thousand-RPC-call scan; the manual
 * Refresh button calls it without `auto` and always scans.
 *
 * ⚠️ Like `useCloakWithdraw`, the SDK-coupled modules (`keys.ts`,
 * `shieldedScan.ts`) are reached only through a dynamic `import()` inside the
 * callbacks - see that hook's module comment.
 */

export interface UseShieldedBalanceResult {
  readonly balances: readonly ShieldedMintBalance[];
  readonly isScanning: boolean;
  readonly error: Error | null;
  /**
   * True when the last scan hit its signature budget before reaching the
   * scan floor, i.e. the balances shown may be incomplete. Surfaced so the
   * UI never renders a truncated scan as a confident "no private balance".
   */
  readonly isPartial: boolean;
  readonly hasScanned: boolean;
  refresh: (options?: { auto?: boolean }) => Promise<void>;
}

export function useShieldedBalance(
  connection: Connection,
): UseShieldedBalanceResult {
  const signer = useCloakSigner();
  const store = useMemo(() => createLocalStorageNoteStorageBackend(), []);
  const [balances, setBalances] = useState<readonly ShieldedMintBalance[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [isPartial, setIsPartial] = useState(false);
  const [hasScanned, setHasScanned] = useState(false);
  const inFlightRef = useRef(false);

  const refresh = useCallback(
    async (options?: { auto?: boolean }) => {
      if (!signer || !isCloakPrivateBalanceEnabled() || inFlightRef.current) {
        return;
      }
      inFlightRef.current = true;
      setIsScanning(true);
      setError(null);
      try {
        const config = getCloakConfig();
        const programId = new PublicKey(config.programId);
        const walletAddress = signer.publicKey.toBase58();

        const { deriveCloakKeys } = await import('./keys');
        const keys = await deriveCloakKeys(signer.signMessage);

        // Cached balances first: the user sees their real balance immediately,
        // and the scan below only ever adds to it.
        const cached = await loadNoteStore(
          store,
          walletAddress,
          keys.masterSeed,
        );
        setBalances(computeAllShieldedBalances(cached));

        const lastScanAtMs = cached.lastScanAtMs ?? 0;
        const throttled =
          options?.auto === true &&
          Date.now() - lastScanAtMs < SHIELDED_SCAN_THROTTLE_MS;
        if (throttled) {
          setHasScanned(true);
          return;
        }

        const { scanForShieldedNotes } = await import('./shieldedScan');
        const result = await scanForShieldedNotes({
          connection,
          programId,
          mints: CLOAK_SUPPORTED_MINTS,
          keys,
          walletAddress,
          store,
        });
        // A carrier whose declared commitment could not be bound to its
        // decrypted contents is not counted as balance (it could be anyone's
        // claim), but it does mean the shown balance may be short - so it is
        // surfaced the same way a truncated sweep used to be.
        setIsPartial(result.unverifiedCarriers > 0);

        const state = await loadNoteStore(
          store,
          walletAddress,
          keys.masterSeed,
        );
        setBalances(computeAllShieldedBalances(state));
        setHasScanned(true);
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
    },
    [signer, connection, store],
  );

  return { balances, isScanning, error, isPartial, hasScanned, refresh };
}
