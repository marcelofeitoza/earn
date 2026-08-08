'use client';

import type { Connection, PublicKey } from '@solana/web3.js';
import posthog from 'posthog-js';
import { useCallback, useMemo, useState } from 'react';

import { deriveCloakKeys } from './keys';
import { createLocalStorageNoteStorageBackend } from './noteStore';
import { useCloakSigner } from './signerContext';
import {
  unshieldFromStore,
  UnshieldFromStorePreflightError,
} from './unshieldFromStore';

/**
 * React glue for `unshieldFromStore.ts`: derives keys, spends selected
 * winner-owned notes to a public recipient, and reports staged progress -
 * mirrors `useCloakWithdraw.ts`'s state-machine shape (explicit `unshield()`
 * call, not auto-run; posthog events; `reset()` for a fresh attempt).
 *
 * Stage naming differs from `useCloakWithdraw`'s (no `shielding` - there is
 * no deposit leg here, only spending already-owned notes) - `resolving`
 * covers `unshieldFromStore.ts`'s own `'resolving-merkle-tree'`/`'withdrawing'`
 * progress strings, and `proving` is detected the same way
 * `useCloakWithdraw.ts` already does for the SDK's free-text proof status.
 */

type CloakUnshieldStage =
  | 'deriving-keys'
  | 'resolving'
  | 'proving'
  | 'withdrawing';

export type CloakUnshieldState =
  | { status: 'idle' }
  | { status: CloakUnshieldStage; detail?: string }
  | { status: 'success'; signature: string; changeAmount: bigint | null }
  | { status: 'error'; message: string };

export interface StartUnshieldParams {
  readonly connection: Connection;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly recipient: PublicKey;
}

export interface UseCloakUnshieldResult {
  readonly state: CloakUnshieldState;
  unshield: (params: StartUnshieldParams) => Promise<void>;
  reset: () => void;
}

function looksLikeProvingStatus(status: string): boolean {
  return /proof|proving|witness/i.test(status);
}

function stageForStatus(status: string): CloakUnshieldStage {
  if (status === 'resolving-merkle-tree') return 'resolving';
  if (looksLikeProvingStatus(status)) return 'proving';
  return 'withdrawing';
}

export function useCloakUnshield(): UseCloakUnshieldResult {
  const signer = useCloakSigner();
  const store = useMemo(() => createLocalStorageNoteStorageBackend(), []);
  const [state, setState] = useState<CloakUnshieldState>({ status: 'idle' });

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
        setState({
          status: 'success',
          signature: result.signature,
          changeAmount: result.changeAmount,
        });
        posthog.capture('private unshield complete_wallet drawer');
      } catch (error) {
        const message =
          error instanceof UnshieldFromStorePreflightError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        setState({ status: 'error', message });
        posthog.capture('private unshield failed_wallet drawer');
      }
    },
    [signer, store],
  );

  const reset = useCallback(() => setState({ status: 'idle' }), []);

  return { state, unshield, reset };
}
