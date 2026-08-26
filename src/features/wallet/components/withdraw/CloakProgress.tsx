import { type Connection, type PublicKey } from '@solana/web3.js';
import { CheckIcon, Loader2, RotateCw, XIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/utils/cn';

import type { CloakWithdrawResult } from '../../cloak/privateWithdraw';
import { useCloakWithdraw } from '../../cloak/useCloakWithdraw';

/**
 * Staged progress UI for an in-flight Cloak private withdrawal, driven by
 * `useCloakWithdraw`'s state machine. Rendered by `WithdrawFundsFlow` for the
 * `'cloak-progress'` drawer view - see that file for how `mode`/`startParams`
 * are decided (a form submit with the toggle on vs. the "Resume" banner).
 */

export interface CloakStartParams {
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly recipient: PublicKey;
}

interface CloakProgressProps {
  connection: Connection;
  mode: 'start' | 'resume';
  startParams?: CloakStartParams;
  onDone: (result: CloakWithdrawResult) => void;
}

const STAGES = [
  { key: 'deriving-keys', label: 'Deriving private keys' },
  { key: 'shielding', label: 'Shielding funds' },
  { key: 'proving', label: 'Generating proof' },
  { key: 'withdrawing', label: 'Withdrawing privately' },
] as const;

function stageIndexFor(status: string): number {
  const index = STAGES.findIndex((stage) => stage.key === status);
  if (index !== -1) return index;
  if (status === 'success') return STAGES.length;
  return -1;
}

export function CloakProgress({
  connection,
  mode,
  startParams,
  onDone,
}: CloakProgressProps) {
  const { state, hasPending, checkPending, start, resume, reset } =
    useCloakWithdraw();
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (mode === 'start' && startParams) {
      void start({ connection, ...startParams });
    } else {
      void resume({ connection });
    }
    // Runs once on mount only - `mode`/`startParams` are fixed for the
    // lifetime of this view (a new submit or a new resume click remounts it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (state.status === 'success') {
      onDone(state);
    }
    if (state.status === 'error') {
      void checkPending();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  // `stageIndexFor` returns -1 for 'idle'/'error', which would blank out the
  // whole checklist the moment something fails - losing the one piece of
  // context that tells the user how far the withdrawal actually got (and, on
  // the shield leg specifically, whether funds have already moved). Remember
  // the furthest stage reached so a failure freezes the list there instead.
  const furthestStageRef = useRef(-1);
  const stageIndex = stageIndexFor(state.status);
  if (stageIndex > furthestStageRef.current) {
    furthestStageRef.current = stageIndex;
  }
  const currentStageIndex =
    stageIndex === -1 ? furthestStageRef.current : stageIndex;
  const failedStageIndex = state.status === 'error' ? currentStageIndex : -1;

  const handleRetry = () => {
    reset();
    startedRef.current = true;
    if (hasPending) {
      void resume({ connection });
    } else if (mode === 'start' && startParams) {
      void start({ connection, ...startParams });
    }
  };

  return (
    <div className="space-y-6 py-4">
      <div className="space-y-3">
        {STAGES.map((stage, index) => {
          const isDone = currentStageIndex > index;
          const isFailed = failedStageIndex === index;
          const isActive = currentStageIndex === index && !isFailed;
          return (
            <div key={stage.key} className="flex items-center gap-3">
              <span
                className={cn(
                  'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium',
                  isDone && 'border-green-500 bg-green-500 text-white',
                  isFailed && 'border-red-500 text-red-600',
                  isActive &&
                    !isDone &&
                    'border-brand-purple text-brand-purple',
                  !isDone &&
                    !isActive &&
                    !isFailed &&
                    'border-slate-200 text-slate-300',
                )}
              >
                {isDone ? (
                  <CheckIcon className="h-3.5 w-3.5" />
                ) : isFailed ? (
                  <XIcon className="h-3.5 w-3.5" />
                ) : isActive ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  index + 1
                )}
              </span>
              <span
                className={cn(
                  'text-sm font-medium',
                  isDone
                    ? 'text-slate-600'
                    : isFailed
                      ? 'text-red-700'
                      : isActive
                        ? 'text-slate-900'
                        : 'text-slate-400',
                )}
              >
                {stage.label}
              </span>
            </div>
          );
        })}
      </div>

      {state.status === 'error' ? (
        <div className="space-y-3 rounded-lg border border-red-100 bg-red-50 px-4 py-3">
          <p className="text-sm font-medium text-red-800">
            Private withdrawal failed
          </p>
          <p className="text-xs text-red-700">{state.message}</p>
          <Button className="w-full" onClick={handleRetry}>
            <RotateCw className="mr-2 h-4 w-4" />
            {hasPending ? 'Resume' : 'Retry'}
          </Button>
        </div>
      ) : (
        <p className="text-center text-xs text-slate-400">
          Keep this window open until your private withdrawal finishes.
        </p>
      )}
    </div>
  );
}
