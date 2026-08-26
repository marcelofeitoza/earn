import { PublicKey } from '@solana/web3.js';
import { InfoIcon, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { type UseFormReturn } from 'react-hook-form';

import { AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { Switch } from '@/components/ui/switch';
import { Tooltip } from '@/components/ui/tooltip';
import { useTokenByMintAddress } from '@/constants/tokenList';

import {
  estimateCloakFee,
  estimateCloakNetAmount,
  isCloakAmountAboveFee,
  isCloakEnabled,
  isCloakSupportedMint,
} from '@/features/wallet/cloak/config';

import { type TokenAsset } from '../../types/TokenAsset';
import { type WithdrawFormData } from '../../utils/withdrawFormSchema';
import { TokenAmountInput } from './TokenAmountInput';

interface WithdrawFormProps {
  form: UseFormReturn<WithdrawFormData>;
  selectedToken?: TokenAsset;
  onSubmit: (values: WithdrawFormData, isPrivate: boolean) => Promise<string>;
  tokens: TokenAsset[];
  isProcessing: boolean;
}

export const WithdrawForm = ({
  form,
  selectedToken,
  onSubmit,
  tokens,
  isProcessing,
}: WithdrawFormProps) => {
  const [isPrivateWithdraw, setIsPrivateWithdraw] = useState(false);

  const hasInsufficientBalance =
    selectedToken && Number(form.watch('amount')) > selectedToken.amount;

  const selectedMint = selectedToken
    ? new PublicKey(selectedToken.tokenAddress)
    : null;
  const isPrivateAvailable =
    isCloakEnabled() && !!selectedMint && isCloakSupportedMint(selectedMint);

  const tokenMetadata = useTokenByMintAddress(selectedToken?.tokenAddress);
  const decimals = tokenMetadata?.decimals ?? 9;
  const amountValue = Number(form.watch('amount'));
  const amountRaw =
    selectedMint && Number.isFinite(amountValue) && amountValue > 0
      ? BigInt(Math.round(amountValue * 10 ** decimals))
      : 0n;
  const estimatedFeeRaw =
    selectedMint && amountRaw > 0n
      ? estimateCloakFee(amountRaw, selectedMint)
      : 0n;
  const estimatedFeeDisplay = (
    Number(estimatedFeeRaw) /
    10 ** decimals
  ).toLocaleString(undefined, { maximumFractionDigits: decimals });
  const netAmountDisplay = (
    (selectedMint && amountRaw > 0n
      ? Number(estimateCloakNetAmount(amountRaw, selectedMint))
      : 0) /
    10 ** decimals
  ).toLocaleString(undefined, { maximumFractionDigits: decimals });
  // The Cloak fee is taken out of the amount released from the pool, so an
  // amount at or below the fee leaves the recipient nothing and is rejected
  // by `runPrivateWithdraw`'s preflight. For native SOL the fixed component
  // alone is 0.005 SOL, so this is reachable with realistic inputs - block
  // the submit instead of letting the user discover it after signing.
  const cloakFeeSwallowsAmount =
    !!selectedMint &&
    amountRaw > 0n &&
    !isCloakAmountAboveFee(amountRaw, selectedMint);
  const blockedByCloakFee =
    isPrivateAvailable && isPrivateWithdraw && cloakFeeSwallowsAmount;

  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit((values) =>
          onSubmit(values, isPrivateAvailable && isPrivateWithdraw),
        )}
        className="space-y-6"
      >
        <div className="space-y-1.5">
          <FormLabel className="flex justify-between text-xs text-slate-500 sm:text-xs">
            <p>ASSET</p>
            <p>AMOUNT</p>
          </FormLabel>
          <div className="space-y-1">
            <TokenAmountInput
              tokens={tokens}
              selectedToken={selectedToken}
              onTokenChange={(value) => {
                form.setValue('tokenAddress', value);
                form.trigger('tokenAddress');
              }}
              amount={form.watch('amount')}
              onAmountChange={(value) => {
                form.setValue('amount', value);
                form.trigger('amount');
              }}
            />
            {selectedToken && !hasInsufficientBalance && (
              <div className="flex justify-between text-xs font-medium text-slate-500">
                <span>
                  Balance:{' '}
                  {new Intl.NumberFormat('en-US').format(selectedToken.amount)}{' '}
                  {selectedToken.tokenSymbol}
                </span>
                <span>
                  ~
                  {selectedToken
                    ? (
                        Number(form.watch('amount') || 0) *
                        ((selectedToken.usdValue || 0) /
                          (selectedToken.amount || 1))
                      ).toLocaleString() || '0'
                    : '0'}{' '}
                  USD
                </span>
              </div>
            )}
            {hasInsufficientBalance && (
              <p className="text-destructive text-xs font-medium">
                Insufficient Balance
              </p>
            )}
          </div>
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
                  onBlur={() => {
                    form.trigger('recipientAddress');
                  }}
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

        {isPrivateAvailable && (
          <div className="flex items-start justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
            <div className="space-y-1">
              <div className="flex items-center gap-1.5">
                <span className="text-sm font-medium text-slate-700">
                  Withdraw privately via Cloak
                </span>
                <Tooltip
                  content={
                    <div className="max-w-64 space-y-1.5">
                      <p>
                        Cloak charges a small fee (~
                        {estimatedFeeDisplay || '0'}{' '}
                        {selectedToken?.tokenSymbol} on this amount) on top of
                        network fees.
                      </p>
                      <p>
                        Your wallet needs about 0.01 SOL of gas to sign the
                        private step - if that&apos;s not enough, we&apos;ll
                        show the exact shortfall.
                      </p>
                      <p>
                        Funds are shielded and withdrawn back-to-back, so the
                        timing can still be linked even though the wallets
                        themselves are not.
                      </p>
                    </div>
                  }
                >
                  <InfoIcon className="h-3.5 w-3.5 text-slate-400" />
                </Tooltip>
              </div>
              {isPrivateWithdraw &&
                amountRaw > 0n &&
                !cloakFeeSwallowsAmount && (
                  <p className="text-xs text-slate-500">
                    Estimated fee: ~{estimatedFeeDisplay}{' '}
                    {selectedToken?.tokenSymbol} · recipient receives ~
                    {netAmountDisplay} {selectedToken?.tokenSymbol}
                  </p>
                )}
              {isPrivateWithdraw && cloakFeeSwallowsAmount && (
                <p className="text-destructive text-xs font-medium">
                  The ~{estimatedFeeDisplay} {selectedToken?.tokenSymbol}{' '}
                  private-withdrawal fee is larger than this amount - the
                  recipient would receive nothing. Withdraw more, or turn off
                  private withdrawal.
                </p>
              )}
            </div>
            <Switch
              checked={isPrivateWithdraw}
              onCheckedChange={setIsPrivateWithdraw}
              aria-label="Withdraw privately via Cloak"
            />
          </div>
        )}

        <Button
          type="submit"
          className="w-full font-semibold"
          disabled={
            !form.formState.isValid ||
            form.formState.isSubmitting ||
            hasInsufficientBalance ||
            blockedByCloakFee ||
            isProcessing
          }
        >
          {form.formState.isSubmitting ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Withdrawing...
            </>
          ) : (
            'Withdraw Funds'
          )}
        </Button>
      </form>
      <div className="mt-3 flex gap-2 rounded-lg border border-yellow-100 bg-yellow-50 px-4 pt-2 pb-4">
        <p className="mt-1.5 h-fit w-[3.3rem] rounded-full bg-yellow-500 text-center text-sm font-bold text-white">
          !
        </p>
        <div>
          <AlertTitle className="mt-1 text-base font-semibold text-yellow-800">
            Heads up!
          </AlertTitle>
          <AlertDescription className="text-xs text-yellow-800">
            Once you click on &quot;Withdraw Funds&quot;, your tokens will be
            sent instantly and permanently. Please double-check all details
            before proceeding, as transactions cannot be reversed.
          </AlertDescription>
        </div>
      </div>
    </Form>
  );
};
