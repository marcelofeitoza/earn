import { Loader2, RefreshCw } from 'lucide-react';

import BiSolidCoinStack from '@/components/icons/BiSolidCoinStack';
import { Button } from '@/components/ui/button';
import { useTokenLookup } from '@/constants/tokenList';
import { cn } from '@/utils/cn';

import { WSOL_MINT_ADDRESS } from '../../cloak/config';
import { type UseShieldedBalanceResult } from '../../cloak/useShieldedBalance';
import { type DrawerView } from '../../types/WalletTypes';

interface ShieldedBalanceProps extends UseShieldedBalanceResult {
  setView: (view: DrawerView) => void;
}

/**
 * "Private balance" section for the wallet drawer's main view - per-mint
 * shielded balances discovered by an incremental note scan
 * (`useShieldedBalance.ts`, hoisted to `WalletDrawer.tsx` so this component
 * and `CloakUnshieldFlow.tsx` share one scan instead of each running their
 * own). Row markup/classNames mirror `TokenList.tsx`'s real asset rows,
 * matching the drawer's visual language; the USD column is deliberately
 * omitted - there is no price feed for shielded notes, and showing a
 * fabricated $0.00 would misrepresent a real balance.
 */
export function ShieldedBalance({
  balances,
  isScanning,
  error,
  isPartial,
  hasScanned,
  refresh,
  setView,
}: ShieldedBalanceProps) {
  const { getByMintAddress } = useTokenLookup();
  const spendable = balances.filter((balance) => balance.amount > 0n);

  return (
    <div>
      <div className="flex items-center justify-between border-b px-6 pt-6 pb-2 sm:px-8">
        <span className="text-sm font-medium text-slate-500">
          Private balance
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={isScanning}
          className="flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-slate-600 disabled:opacity-50"
        >
          <RefreshCw className={cn('h-3 w-3', isScanning && 'animate-spin')} />
          {isScanning ? 'Scanning…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <p className="px-6 py-3 text-xs text-red-500 sm:px-8">
          Couldn&apos;t load your private balance ({error.message}).
        </p>
      )}

      {!error && isScanning && spendable.length === 0 && (
        <div className="flex items-center gap-2 px-6 py-6 text-sm text-slate-400 sm:px-8">
          <Loader2 className="h-4 w-4 animate-spin" />
          Scanning for private payments…
        </div>
      )}

      {!error && !isScanning && spendable.length === 0 && (
        <div className="flex flex-col items-center gap-1 px-6 py-8 sm:px-8">
          <BiSolidCoinStack className="h-8 w-8 text-slate-400" />
          <p className="mt-3 text-center text-sm font-medium text-slate-400">
            {isPartial ? 'Scan incomplete' : 'No private balance yet'}
          </p>
          <p className="px-4 text-center text-xs text-slate-400">
            {isPartial
              ? "We couldn't finish checking your history in one pass. Refresh to keep looking - don't treat this as an empty balance yet."
              : hasScanned
                ? 'Payments sent to your private Cloak address will show up here.'
                : 'Refresh to check for payments sent to your private Cloak address.'}
          </p>
        </div>
      )}

      {/* A truncated scan can also hide notes when some were found, so the
          warning is not limited to the empty state above. */}
      {!error && !isScanning && isPartial && spendable.length > 0 && (
        <p className="px-6 pt-3 text-xs text-amber-600 sm:px-8">
          This scan didn&apos;t reach the end of your history - there may be
          more private balance than shown. Refresh to continue.
        </p>
      )}

      {spendable.length > 0 && (
        <div className="mt-0.5">
          {spendable.map((balance) => {
            const meta = getByMintAddress(balance.mintAddress);
            const decimals =
              meta?.decimals ??
              (balance.mintAddress === WSOL_MINT_ADDRESS ? 9 : 6);
            const amount = Number(balance.amount) / 10 ** decimals;
            return (
              <div key={balance.mintAddress} className="overflow-hidden">
                <div className="h-auto w-full px-6 py-2 sm:px-8 sm:py-4">
                  <div className="flex w-full items-center justify-between">
                    <div className="flex items-center gap-3">
                      {meta?.icon && (
                        <img
                          src={meta.icon}
                          alt=""
                          className="h-9 w-9 rounded-full sm:h-10 sm:w-10"
                        />
                      )}
                      <div className="text-left">
                        <div className="text-sm font-semibold tracking-tight text-slate-900 sm:text-base">
                          {meta?.tokenName ?? balance.mintAddress}
                        </div>
                        <div className="text-xs font-medium text-slate-500 sm:text-sm">
                          {meta?.tokenSymbol ?? 'Unknown'} · {balance.noteCount}{' '}
                          note
                          {balance.noteCount === 1 ? '' : 's'}
                        </div>
                      </div>
                    </div>
                    <div className="text-sm font-semibold tracking-tight text-slate-900 sm:text-base">
                      {amount.toLocaleString()} {meta?.tokenSymbol}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
          <div className="px-6 pb-4 sm:px-8">
            <Button
              variant="outline"
              className="w-full"
              onClick={() => setView('cloak-unshield')}
            >
              Withdraw to public wallet
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
