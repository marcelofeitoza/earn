'use client';

import type { Connection, PublicKey } from '@solana/web3.js';
import posthog from 'posthog-js';
import { useCallback, useMemo, useRef, useState } from 'react';

import { isCloakEnabled } from './config';
import {
  createLocalStoragePendingStore,
  hasPendingCloakWithdraw,
} from './pendingFlags';
import type {
  CloakWithdrawResult,
  CloakWithdrawStage,
} from './privateWithdraw';
import { type CloakSigner } from './privySigner';
import { useCloakSigner } from './signerContext';

/**
 * React state-machine layer: wires the Privy signer + framework-free
 * orchestrator (`privateWithdraw.ts`) + a `localStorage`-backed
 * `PendingStore` together, and fires the posthog events for this feature.
 * The orchestrator's own progress stages are coarse (preflight ->
 * deriving-keys -> shielding -> withdrawing -> done); `proving` is derived
 * here from the SDK's free-text progress details so the UI can show a
 * distinct "generating proof" step without the orchestrator itself needing
 * to know about "proving" as a concept.
 *
 * ⚠️ `privateWithdraw.ts` is reached ONLY through a dynamic `import()` inside
 * the async callbacks below, and `CloakWithdrawStage` is imported with
 * `import type` (fully erased at compile time). That is what keeps
 * `@cloak.dev/sdk` - and the ~112KB gzipped snarkjs/ffjavascript/circomlibjs
 * proving stack behind it - out of the bundle of every page that mounts the
 * wallet drawer. A plain `import { runPrivateWithdraw } from
 * './privateWithdraw'` here silently undoes that; see `config.ts`'s module
 * comment and `CLOAK_MERGE_CHECKLIST.md` § "Bundle" for how to verify.
 */

export type CloakWithdrawState =
  | { status: 'idle' }
  | { status: 'deriving-keys' }
  | { status: 'shielding'; detail?: string }
  | { status: 'proving'; detail?: string }
  | { status: 'withdrawing'; detail?: string }
  | ({ status: 'success' } & CloakWithdrawResult)
  | { status: 'error'; stage: CloakWithdrawStage; message: string };

export interface StartPrivateWithdrawParams {
  readonly connection: Connection;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly recipient: PublicKey;
}

export interface UseCloakWithdrawResult {
  readonly state: CloakWithdrawState;
  readonly signer: CloakSigner | null;
  readonly hasPending: boolean;
  checkPending: () => Promise<void>;
  start: (params: StartPrivateWithdrawParams) => Promise<void>;
  resume: (params: { connection: Connection }) => Promise<void>;
  reset: () => void;
}

function looksLikeProvingDetail(detail: string | undefined): boolean {
  if (!detail) return false;
  return /proof|proving|witness/i.test(detail);
}

export function useCloakWithdraw(): UseCloakWithdrawResult {
  // useCloakSigner() falls through to the real useCloakPrivySigner() unless
  // a CloakSignerProvider is mounted above the caller (dev/harness-only
  // today) - byte-for-byte the same signer this hook used before.
  const signer = useCloakSigner();
  const store = useMemo(() => createLocalStoragePendingStore(), []);

  const [state, setState] = useState<CloakWithdrawState>({ status: 'idle' });
  const [hasPending, setHasPending] = useState(false);
  const lastStageRef = useRef<CloakWithdrawStage>('preflight');

  const checkPending = useCallback(async () => {
    if (!signer || !isCloakEnabled()) {
      setHasPending(false);
      return;
    }
    const pending = await hasPendingCloakWithdraw(
      store,
      signer.publicKey.toBase58(),
    );
    setHasPending(pending);
  }, [signer, store]);

  const onProgress = useCallback(
    (stage: CloakWithdrawStage, detail?: string) => {
      lastStageRef.current = stage;
      // The drawer shows four coarse stages; the SDK emits a much finer trace
      // underneath (ALT sizing, relay submission, proof timing). The demo
      // harness is where someone is watching a flow to understand it, so let
      // that trace through to the console there — and only there.
      if (process.env.NEXT_PUBLIC_CLOAK_DEMO === '1' && detail) {
        // eslint-disable-next-line no-console
        console.info(`[cloak:${stage}]`, detail);
      }
      if (stage === 'preflight' || stage === 'done') return;
      if (stage === 'deriving-keys') {
        setState({ status: 'deriving-keys' });
        return;
      }
      if (looksLikeProvingDetail(detail)) {
        setState({ status: 'proving', detail });
        return;
      }
      setState({ status: stage, detail });
    },
    [],
  );

  const start = useCallback(
    async (params: StartPrivateWithdrawParams) => {
      if (!signer) {
        setState({
          status: 'error',
          stage: 'preflight',
          message: 'No Cloak signer available yet.',
        });
        return;
      }
      lastStageRef.current = 'preflight';
      posthog.capture('private withdraw start_wallet drawer');
      try {
        const { runPrivateWithdraw } = await import('./privateWithdraw');
        const result = await runPrivateWithdraw({
          signer,
          connection: params.connection,
          mint: params.mint,
          amountRaw: params.amountRaw,
          recipient: params.recipient,
          store,
          onProgress,
        });
        setState({
          status: 'success',
          ...result,
        });
        setHasPending(false);
        posthog.capture('private withdraw complete_wallet drawer');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setState({ status: 'error', stage: lastStageRef.current, message });
        posthog.capture('private withdraw failed_wallet drawer');
      }
    },
    [signer, store, onProgress],
  );

  const resume = useCallback(
    async (params: { connection: Connection }) => {
      if (!signer) {
        setState({
          status: 'error',
          stage: 'preflight',
          message: 'No Cloak signer available yet.',
        });
        return;
      }
      lastStageRef.current = 'deriving-keys';
      posthog.capture('private withdraw resume_wallet drawer');
      try {
        const { resumePrivateWithdraw } = await import('./privateWithdraw');
        const result = await resumePrivateWithdraw({
          signer,
          connection: params.connection,
          store,
          onProgress,
        });
        if (!result) {
          setState({ status: 'idle' });
          setHasPending(false);
          return;
        }
        setState({
          status: 'success',
          ...result,
        });
        setHasPending(false);
        posthog.capture('private withdraw complete_wallet drawer');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setState({ status: 'error', stage: lastStageRef.current, message });
        posthog.capture('private withdraw failed_wallet drawer');
      }
    },
    [signer, store, onProgress],
  );

  const reset = useCallback(() => setState({ status: 'idle' }), []);

  return { state, signer, hasPending, checkPending, start, resume, reset };
}
