import { zodResolver } from '@hookform/resolvers/zod';
import { type Connection, PublicKey } from '@solana/web3.js';
import { CheckIcon, ChevronDown, Loader2, RotateCw } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { useForm } from 'react-hook-form';

import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTokenLookup } from '@/constants/tokenList';
import { cn } from '@/utils/cn';

import {
  estimateCloakFee,
  estimateCloakNetAmount,
  isCloakAmountAboveFee,
  WSOL_MINT_ADDRESS,
} from '../../cloak/config';
import { type ShieldedMintBalance } from '../../cloak/shieldedBalance';
import {
  type StartUnshieldParams,
  useCloakUnshield,
} from '../../cloak/useCloakUnshield';
import { type TxData } from '../../types/TxData';
import { type DrawerView } from '../../types/WalletTypes';
import {
  type WithdrawFormData,
  withdrawFormSchema,
} from '../../utils/withdrawFormSchema';

interface CloakUnshieldFlowProps {
  connection: Connection;
  balances: readonly ShieldedMintBalance[];
  isScanning: boolean;
  setView: (view: DrawerView) => void;
  setTxData: (txData: TxData) => void;
}

const STAGES = [
  { key: 'deriving-keys', label: 'Deriving private keys' },
  { key: 'resolving', label: 'Resolving shielded notes' },
  { key: 'proving', label: 'Generating proof' },
  { key: 'withdrawing', label: 'Withdrawing to public wallet' },
] as const;

function stageIndexFor(status: string): number {
  const index = STAGES.findIndex((stage) => stage.key === status);
  if (index !== -1) return index;
  if (status === 'success' || status === 'recovered') return STAGES.length;
  return -1;
}

/**
 * "Unshield / Withdraw to public" flow for winner-owned shielded notes
 * (`unshieldFromStore.ts`, via `useCloakUnshield.ts`) - pick a mint (limited
 * to ones with a shielded balance, i.e. already Cloak-mint-gated by
 * `balances`), an amount, and a public recipient, then a staged progress
 * view.
 *
 * The staged-progress markup below mirrors `CloakProgress.tsx`'s visuals
 * exactly (same classNames) but is its own render, not a shared import: this
 * flow's stage list differs (no shield leg - resolving already-owned notes
 * instead) from a state shape `useCloakWithdraw()` doesn't produce.
 */
export function CloakUnshieldFlow({
  connection,
  balances,
  isScanning,
  setView,
  setTxData,
}: CloakUnshieldFlowProps) {
  const { state, hasPending, checkPending, resolvePending, unshield, reset } =
    useCloakUnshield();
  const { getByMintAddress } = useTokenLookup();
  const lastParamsRef = useRef<StartUnshieldParams | null>(null);

  // A pre-spend checkpoint left by a crashed/abandoned unshield means we do
  // not know whether those notes are already nullified on chain. Starting a
  // new spend over it would either double-spend or lose the record, so this
  // view refuses to show the form until it is settled - see
  // `unshieldFromStore.ts`'s `resolvePendingCloakUnshield`.
  useEffect(() => {
    void checkPending();
  }, [checkPending]);

  const spendable = useMemo(
    () => balances.filter((balance) => balance.amount > 0n),
    [balances],
  );

  const form = useForm<WithdrawFormData>({
    resolver: zodResolver(withdrawFormSchema),
    defaultValues: {
      tokenAddress: spendable[0]?.mintAddress ?? '',
      amount: '',
      recipientAddress: '',
    },
  });

  const selectedMintAddress = form.watch('tokenAddress');
  const selectedBalance = spendable.find(
    (balance) => balance.mintAddress === selectedMintAddress,
  );
  const tokenMetadata = getByMintAddress(selectedMintAddress);
  const decimals =
    tokenMetadata?.decimals ??
    (selectedMintAddress === WSOL_MINT_ADDRESS ? 9 : 6);
  const availableAmount = selectedBalance
    ? Number(selectedBalance.amount) / 10 ** decimals
    : 0;

  const amountValue = Number(form.watch('amount'));
  const hasInsufficientBalance =
    !!selectedBalance &&
    Number.isFinite(amountValue) &&
    amountValue > availableAmount;

  const amountRaw =
    selectedBalance && Number.isFinite(amountValue) && amountValue > 0
      ? BigInt(Math.round(amountValue * 10 ** decimals))
      : 0n;
  const estimatedFeeRaw =
    selectedMintAddress && amountRaw > 0n
      ? estimateCloakFee(amountRaw, new PublicKey(selectedMintAddress))
      : 0n;
  const estimatedFeeDisplay = (
    Number(estimatedFeeRaw) /
    10 ** decimals
  ).toLocaleString(undefined, { maximumFractionDigits: decimals });
  const selectedMint = selectedMintAddress
    ? new PublicKey(selectedMintAddress)
    : null;
  const netAmountRaw =
    selectedMint && amountRaw > 0n
      ? estimateCloakNetAmount(amountRaw, selectedMint)
      : 0n;
  const netAmountDisplay = (
    Number(netAmountRaw) /
    10 ** decimals
  ).toLocaleString(undefined, { maximumFractionDigits: decimals });
  // The fee is taken out of what the pool releases, so an amount at or below
  // the fee sends the recipient nothing. `unshieldFromStore` rejects this too;
  // catching it here avoids burning a proving round-trip to learn it.
  const feeSwallowsAmount =
    !!selectedMint &&
    amountRaw > 0n &&
    !isCloakAmountAboveFee(amountRaw, selectedMint);

  useEffect(() => {
    if (state.status === 'success') {
      setTxData({
        signature: state.signature,
        tokenAddress: form.getValues('tokenAddress'),
        amount: form.getValues('amount'),
        recipientAddress: form.getValues('recipientAddress'),
        timestamp: Date.now(),
        type: 'Withdrawn',
      });
      setView('success');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const onSubmit = (values: WithdrawFormData) => {
    const params: StartUnshieldParams = {
      connection,
      mint: new PublicKey(values.tokenAddress),
      amountRaw: BigInt(Math.round(Number(values.amount) * 10 ** decimals)),
      recipient: new PublicKey(values.recipientAddress),
    };
    lastParamsRef.current = params;
    void unshield(params);
  };

  const handleRetry = () => {
    reset();
    if (lastParamsRef.current) void unshield(lastParamsRef.current);
  };

  if (state.status !== 'idle') {
    const currentStageIndex = stageIndexFor(state.status);
    return (
      <div className="space-y-6 py-4">
        <div className="space-y-3">
          {STAGES.map((stage, index) => {
            const isDone = currentStageIndex > index;
            const isActive = currentStageIndex === index;
            return (
              <div key={stage.key} className="flex items-center gap-3">
                <span
                  className={cn(
                    'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs font-medium',
                    isDone && 'border-green-500 bg-green-500 text-white',
                    isActive &&
                      !isDone &&
                      'border-brand-purple text-brand-purple',
                    !isDone && !isActive && 'border-slate-200 text-slate-300',
                  )}
                >
                  {isDone ? (
                    <CheckIcon className="h-3.5 w-3.5" />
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

        {state.status === 'recovered' ? (
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
            <p className="text-sm font-medium text-slate-800">
              {state.outcome === 'settled'
                ? 'That withdrawal had already gone through'
                : state.outcome === 'not-submitted'
                  ? 'That withdrawal never went through'
                  : "We couldn't confirm that withdrawal yet"}
            </p>
            <p className="text-xs text-slate-600">
              {state.outcome === 'settled'
                ? 'Your private balance has been brought back in sync with the chain, including any change from that withdrawal.'
                : state.outcome === 'not-submitted'
                  ? 'Your private balance is untouched and those funds are still yours to withdraw. You can start the withdrawal again.'
                  : "The relay is still catching up, so we can't yet tell whether it landed. Nothing has been changed. Try again shortly."}
            </p>
            <Button className="w-full" onClick={reset}>
              Back to withdrawal
            </Button>
          </div>
        ) : state.status === 'error' ? (
          <div className="space-y-3 rounded-lg border border-red-100 bg-red-50 px-4 py-3">
            <p className="text-sm font-medium text-red-800">
              Private withdrawal failed
            </p>
            <p className="text-xs text-red-700">{state.message}</p>
            {hasPending ? (
              <>
                <p className="text-xs text-red-700">
                  This withdrawal may have been submitted before it failed, so
                  retrying could spend the same funds twice. Check what actually
                  happened first.
                </p>
                <Button
                  className="w-full"
                  onClick={() => void resolvePending({ connection })}
                >
                  <RotateCw className="mr-2 h-4 w-4" />
                  Check what happened
                </Button>
              </>
            ) : (
              <Button className="w-full" onClick={handleRetry}>
                <RotateCw className="mr-2 h-4 w-4" />
                Retry
              </Button>
            )}
          </div>
        ) : (
          <p className="text-center text-xs text-slate-400">
            Keep this window open until your private withdrawal finishes.
          </p>
        )}
      </div>
    );
  }

  if (hasPending) {
    return (
      <div className="space-y-4 py-4">
        <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm font-medium text-amber-900">
            An earlier withdrawal was left unfinished
          </p>
          <p className="text-xs text-amber-800">
            A previous withdrawal from your private balance was submitted but
            never finished recording locally, so we don&apos;t yet know whether
            it went through. We need to check the chain before you withdraw
            again - starting a new one now could try to spend the same funds
            twice.
          </p>
          <Button
            className="w-full"
            onClick={() => void resolvePending({ connection })}
          >
            Check what happened
          </Button>
        </div>
      </div>
    );
  }

  if (spendable.length === 0) {
    return (
      <div className="space-y-2 py-8 text-center">
        <p className="text-sm text-slate-500">
          {isScanning
            ? 'Still scanning for your private balance…'
            : "You don't have a private balance to withdraw yet."}
        </p>
      </div>
    );
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
        <div className="space-y-1.5">
          <FormLabel className="flex justify-between text-xs text-slate-500 sm:text-xs">
            <p>PRIVATE ASSET</p>
            <p>AMOUNT</p>
          </FormLabel>
          <div className="border-input flex rounded-md border">
            <Select
              onValueChange={(value) => {
                form.setValue('tokenAddress', value);
                form.trigger('tokenAddress');
              }}
              value={selectedMintAddress}
            >
              <SelectTrigger className="bg-background w-[140px] rounded-r-none border-0 border-r">
                <SelectValue>
                  {tokenMetadata && (
                    <div className="flex items-center gap-2">
                      <img
                        src={tokenMetadata.icon}
                        alt={tokenMetadata.tokenSymbol}
                        className="h-5 w-5 rounded-full"
                      />
                      <span>{tokenMetadata.tokenSymbol}</span>
                      <ChevronDown className="h-4 w-4 opacity-50" />
                    </div>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {spendable.map((balance) => {
                  const meta = getByMintAddress(balance.mintAddress);
                  return (
                    <SelectItem
                      key={balance.mintAddress}
                      value={balance.mintAddress}
                    >
                      <div className="flex items-center gap-2">
                        {meta?.icon && (
                          <img
                            src={meta.icon}
                            alt={meta.tokenSymbol}
                            className="h-5 w-5 rounded-full"
                          />
                        )}
                        <span>{meta?.tokenSymbol ?? balance.mintAddress}</span>
                      </div>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>

            <Button
              type="button"
              size="sm"
              className="my-auto ml-2 h-auto bg-gray-400 px-1.5 py-0.5 text-[10px] hover:bg-gray-500"
              onClick={() =>
                form.setValue('amount', availableAmount.toString())
              }
              disabled={!selectedBalance}
              tabIndex={0}
              aria-label="Set maximum amount"
            >
              MAX
            </Button>

            <Input
              value={form.watch('amount')}
              onChange={(e) => {
                form.setValue('amount', e.target.value);
                form.trigger('amount');
              }}
              className="rounded-l-none border-0 pr-4 text-right focus-visible:ring-transparent"
              placeholder="0.00"
              inputMode="decimal"
              min="0"
            />
          </div>
          {selectedBalance && !hasInsufficientBalance && (
            <div className="space-y-1">
              <div className="flex justify-between text-xs font-medium text-slate-500">
                <span>
                  Private balance: {availableAmount.toLocaleString()}{' '}
                  {tokenMetadata?.tokenSymbol}
                </span>
                {amountRaw > 0n && (
                  <span>
                    Fee: ~{estimatedFeeDisplay} {tokenMetadata?.tokenSymbol}
                  </span>
                )}
              </div>
              {/* The fee comes out of the amount, so the number the user typed
                  is NOT what the recipient gets. Showing both avoids a
                  surprise that is large for small SOL amounts, where the fixed
                  fee component alone is 0.005 SOL. */}
              {amountRaw > 0n && !feeSwallowsAmount && (
                <div className="text-xs font-medium text-slate-500">
                  Recipient receives: ~{netAmountDisplay}{' '}
                  {tokenMetadata?.tokenSymbol}
                </div>
              )}
            </div>
          )}
          {hasInsufficientBalance && (
            <p className="text-destructive text-xs font-medium">
              Insufficient private balance
            </p>
          )}
          {!hasInsufficientBalance && feeSwallowsAmount && (
            <p className="text-destructive text-xs font-medium">
              The {estimatedFeeDisplay} {tokenMetadata?.tokenSymbol} fee is
              larger than this amount - the recipient would receive nothing.
              Withdraw more.
            </p>
          )}
        </div>

        <FormField
          control={form.control}
          name="recipientAddress"
          render={({ field }) => (
            <FormItem>
              <FormLabel className="mb-2 text-xs text-slate-500 sm:text-xs">
                RECIPIENT&apos;S SOLANA WALLET ADDRESS
              </FormLabel>
              <FormControl>
                <Input
                  {...field}
                  placeholder="Enter recipient address"
                  onBlur={() => form.trigger('recipientAddress')}
                  onChange={(e) => {
                    field.onChange(e);
                    form.trigger('recipientAddress');
                  }}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <p className="text-xs text-slate-400">
          This withdraws from your private balance straight to the recipient -
          the payment that funded it stays unlinked to this wallet.
        </p>

        <Button
          type="submit"
          className="w-full font-semibold"
          disabled={
            !form.formState.isValid ||
            hasInsufficientBalance ||
            feeSwallowsAmount
          }
        >
          Withdraw Privately
        </Button>
      </form>
    </Form>
  );
}
