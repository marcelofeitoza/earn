'use client';

import type { Connection, PublicKey } from '@solana/web3.js';
import posthog from 'posthog-js';
import { useCallback, useMemo, useState } from 'react';

import { isCloakPrivateBalanceEnabled } from './config';
import { createLocalStorageNoteStorageBackend } from './noteStore';
import { hasPendingCloakUnshield } from './pendingFlags';
import { useCloakSigner } from './signerContext';
import type { PendingUnshieldOutcome } from './unshieldFromStore';

/**
 * React glue for `unshieldFromStore.ts`: derives keys, spends selected
 * winner-owned notes to a public recipient, and reports staged progress -
 * mirrors `useCloakWithdraw.ts`'s state-machine shape (explicit `unshield()`
 * call, not auto-run; posthog events; `reset()` for a fresh attempt).
 *
 * Also owns the recovery side of the pre-spend checkpoint: `checkPending()`
 * is a no-decrypt, no-signature existence check the UI calls on mount, and
 * `resolvePending()` settles the checkpoint against chain state. Without
 * these, `unshieldFromStore`'s checkpoint would be written and never read.
 *
 * Stage naming differs from `useCloakWithdraw`'s (no `shielding` - there is
 * no deposit leg here, only spending already-owned notes) - `resolving`
 * covers `unshieldFromStore.ts`'s own `'resolving-merkle-tree'`/`'withdrawing'`
 * progress strings, and `proving` is detected the same way
 * `useCloakWithdraw.ts` already does for the SDK's free-text proof status.
 *
 * ⚠️ `unshieldFromStore.ts` is reached only through a dynamic `import()` -
 * see `useCloakWithdraw.ts`'s module comment for why that matters.
 */

type CloakUnshieldStage =
  | 'deriving-keys'
  | 'resolving'
  | 'proving'
  | 'withdrawing'
  | 'recovering';

export type CloakUnshieldState =
  | { status: 'idle' }
  | { status: CloakUnshieldStage; detail?: string }
  | { status: 'success'; signature: string; changeAmount: bigint | null }
  | { status: 'recovered'; outcome: PendingUnshieldOutcome }
  | { status: 'error'; message: string };

export interface StartUnshieldParams {
  readonly connection: Connection;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly recipient: PublicKey;
}

export interface UseCloakUnshieldResult {
  readonly state: CloakUnshieldState;
  readonly hasPending: boolean;
  checkPending: () => Promise<void>;
  resolvePending: (params: { connection: Connection }) => Promise<void>;
  unshield: (params: StartUnshieldParams) => Promise<void>;
  reset: () => void;
}

function looksLikeProvingStatus(status: string): boolean {
  return /proof|proving|witness/i.test(status);
}

function stageForStatus(status: string): CloakUnshieldStage {
  if (status === 'resolving-merkle-tree') return 'resolving';
  if (status === 'reconciling') return 'recovering';
  if (looksLikeProvingStatus(status)) return 'proving';
  return 'withdrawing';
}

export function useCloakUnshield(): UseCloakUnshieldResult {
  const signer = useCloakSigner();
  const store = useMemo(() => createLocalStorageNoteStorageBackend(), []);
  const [state, setState] = useState<CloakUnshieldState>({ status: 'idle' });
  const [hasPending, setHasPending] = useState(false);

  const checkPending = useCallback(async () => {
    if (!signer || !isCloakPrivateBalanceEnabled()) {
      setHasPending(false);
      return;
    }
    setHasPending(
      await hasPendingCloakUnshield(store, signer.publicKey.toBase58()),
    );
  }, [signer, store]);

  const resolvePending = useCallback(
    async (params: { connection: Connection }) => {
      if (!signer) return;
      setState({ status: 'recovering' });
      posthog.capture('private unshield recover_wallet drawer');
      try {
        const { deriveCloakKeys } = await import('./keys');
        const { resolvePendingCloakUnshield } =
          await import('./unshieldFromStore');
        const keys = await deriveCloakKeys(signer.signMessage);
        const resolution = await resolvePendingCloakUnshield({
          connection: params.connection,
          keys,
          walletAddress: signer.publicKey.toBase58(),
          store,
          onProgress: (status) =>
            setState({ status: stageForStatus(status), detail: status }),
        });
        if (!resolution) {
          setHasPending(false);
          setState({ status: 'idle' });
          return;
        }
        setHasPending(resolution.outcome === 'indeterminate');
        setState({ status: 'recovered', outcome: resolution.outcome });
      } catch (error) {
        setState({
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [signer, store],
  );

  const unshield = useCallback(
    async (params: StartUnshieldParams) => {
      if (!signer) {
        setState({
          status: 'error',
          message: 'No Cloak signer available yet.',
        });
        return;
      }
      setState({ status: 'deriving-keys' });
      posthog.capture('private unshield start_wallet drawer');
      try {
        const { deriveCloakKeys } = await import('./keys');
        const { unshieldFromStore } = await import('./unshieldFromStore');
        const keys = await deriveCloakKeys(signer.signMessage);
        const result = await unshieldFromStore({
          connection: params.connection,
          keys,
          walletAddress: signer.publicKey.toBase58(),
          store,
          mint: params.mint,
          withdrawAmount: params.amountRaw,
          recipient: params.recipient,
          onProgress: (status) =>
            setState({ status: stageForStatus(status), detail: status }),
        });
        setHasPending(false);
        setState({
          status: 'success',
          signature: result.signature,
          changeAmount: result.changeAmount,
        });
        posthog.capture('private unshield complete_wallet drawer');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setState({ status: 'error', message });
        // A failure may have happened after the pre-spend checkpoint was
        // written, so re-read it: the retry button must not offer a plain
        // retry when what the user actually needs is a reconcile.
        void checkPending();
        posthog.capture('private unshield failed_wallet drawer');
      }
    },
    [signer, store, checkPending],
  );

  const reset = useCallback(() => setState({ status: 'idle' }), []);

  return { state, hasPending, checkPending, resolvePending, unshield, reset };
}
