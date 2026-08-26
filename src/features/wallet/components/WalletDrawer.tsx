import { useMfaEnrollment, usePrivy } from '@privy-io/react-auth';
import { Connection } from '@solana/web3.js';
import { ArrowLeft, ArrowUpRight, CopyIcon, X } from 'lucide-react';
import { useRouter } from 'next/router';
import posthog from 'posthog-js';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-tooltip';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SideDrawer, SideDrawerContent } from '@/components/ui/side-drawer';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useUser } from '@/store/user';
import { cn } from '@/utils/cn';
import { formatNumberWithSuffix } from '@/utils/formatNumberWithSuffix';
import { truncatePublicKey } from '@/utils/truncatePublicKey';

import {
  cloakRpcEndpoint,
  cloakRpcWsEndpoint,
  isCloakEnabled,
  isCloakPrivateBalanceEnabled,
} from '@/features/wallet/cloak/config';
import { useCloakWithdraw } from '@/features/wallet/cloak/useCloakWithdraw';
import { useShieldedBalance } from '@/features/wallet/cloak/useShieldedBalance';

import { type TokenAsset } from '../types/TokenAsset';
import { type TxData } from '../types/TxData';
import { type DrawerView } from '../types/WalletTypes';
import { WalletActivity } from './activity/WalletActivity';
import { CloakUnshieldFlow } from './cloak/CloakUnshieldFlow';
import { ShieldedBalance } from './cloak/ShieldedBalance';
import { TokenList } from './tokens/TokenList';
import { WithdrawFundsFlow } from './withdraw/WithdrawFundsFlow';

export function WalletDrawer({
  isOpen,
  onClose,
  tokens,
  isLoading,
  error,
}: {
  isOpen: boolean;
  onClose: () => void;
  tokens: TokenAsset[];
  isLoading: boolean;
  error: Error | null;
}) {
  const [view, setView] = useState<DrawerView>('main');
  const [txData, setTxData] = useState<TxData>({
    signature: '',
    tokenAddress: '',
    amount: '',
    recipientAddress: '',
    timestamp: 0,
    type: 'Withdrawn',
  });

  const { user } = useUser();
  const router = useRouter();

  const { user: privyUser } = usePrivy();
  const { showMfaEnrollmentModal } = useMfaEnrollment();

  const isMD = useBreakpoint('md');

  // Resume banner: existence-only check (no signature prompt) for a Cloak
  // private withdraw left pending by a previous session. `checkPending`
  // reads `localStorage` directly, so it stays accurate across the drawer
  // being re-opened without needing its own polling.
  //
  // `checkPending` is a no-op until Privy has produced a wallet, so `signer`
  // MUST be in the dependency list: the drawer can be open before the wallet
  // exists (`Header.tsx` opens it straight from a `#wallet` hash on mount,
  // with no `ready` gate), and without re-running when the signer arrives the
  // banner would silently never appear for exactly those users.
  const cloakResumeCheck = useCloakWithdraw();
  const cloakSigner = cloakResumeCheck.signer;
  const { checkPending: checkCloakPending } = cloakResumeCheck;
  useEffect(() => {
    if (isOpen && view === 'main' && isCloakEnabled()) {
      void checkCloakPending();
    }
  }, [isOpen, view, cloakSigner, checkCloakPending]);

  // Shared shielded-balance state: hoisted here (rather than owned separately
  // by `ShieldedBalance`/`CloakUnshieldFlow`) so both views read the same
  // store instead of each running its own note scan/signature prompt.
  const cloakConnection = useMemo(
    () =>
      new Connection(cloakRpcEndpoint(), {
        commitment: 'confirmed',
        wsEndpoint: cloakRpcWsEndpoint(),
      }),
    [],
  );
  const shieldedBalance = useShieldedBalance(cloakConnection);
  const { refresh: refreshShieldedBalance } = shieldedBalance;
  // `{ auto: true }` renders the cached balance immediately (no RPC) and only
  // starts a real chain scan when the last one is older than
  // `SHIELDED_SCAN_THROTTLE_MS`. Re-opening the drawer must not re-trigger a
  // multi-thousand-call scan; the section's Refresh button bypasses this.
  // Same `signer` dependency reasoning as the resume check above.
  useEffect(() => {
    if (isOpen && isCloakPrivateBalanceEnabled()) {
      void refreshShieldedBalance({ auto: true });
    }
  }, [isOpen, cloakSigner, refreshShieldedBalance]);

  const handleBack = () => {
    setView('main');
  };

  const totalBalance = tokens?.reduce((acc, token) => {
    return acc + (token.usdValue || 0);
  }, 0);

  const padding = 'px-6 sm:px-8';

  const handleClose = () => {
    const currentPath = window.location.hash;

    if (currentPath === '#wallet') {
      router.push(window.location.pathname, undefined, { shallow: true });
    }

    onClose();
  };

  const handleWithdraw = async () => {
    posthog.capture('withdraw_start');
    if (privyUser?.mfaMethods.length === 0) {
      toast(
        <div className="relative flex flex-col gap-1">
          <X
            className="absolute top-0 right-0 size-4 cursor-pointer text-slate-400 hover:text-slate-700"
            onClick={() => toast.dismiss()}
          />
          <div
            className={cn(
              'text-brand-purple mt-1 pr-6 text-xl font-bold',
              user?.isPro && 'text-zinc-700',
            )}
          >
            Two-Factor Auth is Mandatory
          </div>
          <div className="text-sm text-slate-600">
            Setting up two-factor authentication is mandatory to continue
            withdrawing. This will keep your funds secure.
          </div>
          <Button
            onClick={async () => {
              await showMfaEnrollmentModal();
              setView('withdraw');
            }}
            className={cn(
              'bg-brand-purple hover:bg-brand-purple-dark mt-2 w-full rounded-lg px-4 py-2.5 text-sm font-semibold text-white transition-colors',
              user?.isPro && 'bg-zinc-700 hover:bg-zinc-800',
            )}
          >
            Set up 2FA
          </Button>
        </div>,
        {
          duration: 7000,
          style: {
            border: '1px solid #7471ff',
            padding: '1rem',
          },
          className: 'shadow-lg',
          dismissible: true,
        },
      );
    } else {
      setView('withdraw');
    }
  };

  return (
    <SideDrawer isOpen={isOpen} onClose={handleClose}>
      <SideDrawerContent className="w-screen overflow-hidden sm:w-120">
        <ScrollArea className="h-full overflow-y-auto">
          <X
            className="absolute top-5 right-4 z-10 h-5 w-5 cursor-pointer text-slate-600 sm:hidden"
            onClick={onClose}
          />
          <div className="flex h-full flex-col">
            <div
              className={cn(
                'items-center border-b bg-slate-50 py-5 pb-4',
                padding,
              )}
            >
              <div className="flex items-baseline gap-2">
                <h2 className="text-lg font-semibold tracking-tight">
                  {user?.firstName + "'s Wallet"}
                </h2>
                <CopyButton
                  text={user?.walletAddress || ''}
                  className="flex cursor-pointer items-center gap-1 text-slate-500 hover:text-slate-700"
                  contentProps={{ side: 'right' }}
                  content={'Click to copy'}
                >
                  <p className="text-xs font-medium">
                    {truncatePublicKey(user?.walletAddress)}
                  </p>
                  <CopyIcon className="size-2.5" />
                </CopyButton>
              </div>
              <p className="text-sm font-medium text-slate-500">
                You will receive payments in this wallet each time you win.{' '}
                <a
                  href="https://superteamdao.notion.site/using-your-earn-wallet"
                  className="underline"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Learn more
                </a>{' '}
                about what you can do with your rewards.
              </p>
            </div>
            <div className={cn('bg-slate-50 py-4', padding)}>
              <div className="flex items-baseline gap-1">
                <p className="text-3xl font-semibold tracking-tight text-slate-900">
                  ${formatNumberWithSuffix(totalBalance || 0, 2, true)}
                </p>
                <p className="text-xl font-semibold tracking-tight text-slate-500">
                  USD
                </p>
              </div>
              <p className="text-base font-medium text-slate-400">BALANCE</p>
              {view === 'main' && (
                <div className="w-full items-end justify-between">
                  <Button
                    onClick={handleWithdraw}
                    className={cn(
                      'bg-brand-purple mt-3 rounded-lg px-5 text-base',
                      user?.isPro && 'bg-zinc-700 hover:bg-zinc-800',
                    )}
                    disabled={!tokens?.length}
                  >
                    Withdraw
                    <ArrowUpRight className="h-4 w-4" />
                  </Button>
                  <div
                    onClick={() => showMfaEnrollmentModal()}
                    className="mt-1.5 cursor-pointer py-0.5 text-xs font-semibold text-slate-400 hover:text-slate-500 hover:underline"
                  >
                    {privyUser?.mfaMethods.length === 0
                      ? '+ Add Two Factor Authentication'
                      : 'Edit Two Factor Authentication'}
                  </div>
                </div>
              )}
            </div>
            {view === 'main' && cloakResumeCheck.hasPending && (
              <div className={cn('py-3', padding)}>
                <div className="border-brand-purple/30 bg-brand-purple/5 flex items-center justify-between gap-3 rounded-lg border px-4 py-3">
                  <p className="text-xs font-medium text-slate-600">
                    You have a private withdrawal in progress.
                  </p>
                  <Button
                    size="sm"
                    className={cn(
                      'bg-brand-purple h-auto rounded-lg px-3 py-1.5 text-xs',
                      user?.isPro && 'bg-zinc-700 hover:bg-zinc-800',
                    )}
                    onClick={() => setView('cloak-progress')}
                  >
                    Resume
                  </Button>
                </div>
              </div>
            )}
            {view === 'main' && isCloakPrivateBalanceEnabled() && (
              <ShieldedBalance {...shieldedBalance} setView={setView} />
            )}
            {view === 'main' && (
              <>
                <div
                  className={cn(
                    'border-b pt-6 pb-2 text-sm font-medium text-slate-500',
                    padding,
                  )}
                >
                  Assets
                </div>
                <TokenList
                  tokens={tokens || []}
                  isLoading={isLoading}
                  error={error}
                />

                <div
                  className={cn(
                    'border-b pt-6 pb-2 text-sm font-medium text-slate-500',
                    padding,
                  )}
                >
                  Activity
                </div>
                <WalletActivity setView={setView} setTxData={setTxData} />
              </>
            )}
            {view !== 'main' && (
              <div className="flex items-center border-b py-1.5">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleBack}
                  className="mr-1 ml-4"
                >
                  <ArrowLeft className="h-4 w-4 text-slate-400" />
                </Button>
                <h2 className="text-sm font-medium text-slate-500">
                  {view === 'withdraw' && 'Withdraw Funds'}
                  {view === 'success' && 'Successfully Withdrawn'}
                  {view === 'cloak-progress' && 'Private Withdrawal'}
                  {view === 'cloak-unshield' && 'Withdraw to Public'}
                </h2>
              </div>
            )}
            {view !== 'main' && (
              <div className={cn('flex-1 overflow-y-auto py-4', padding)}>
                {view === 'cloak-unshield' ? (
                  <CloakUnshieldFlow
                    connection={cloakConnection}
                    balances={shieldedBalance.balances}
                    isScanning={shieldedBalance.isScanning}
                    setView={setView}
                    setTxData={setTxData}
                  />
                ) : (
                  <WithdrawFundsFlow
                    tokens={tokens || []}
                    setView={setView}
                    view={view}
                    txData={txData}
                    setTxData={setTxData}
                  />
                )}
              </div>
            )}
            <p className="sticky bottom-0 mt-auto bg-white px-2 py-2 text-center text-xs text-slate-400 sm:text-sm">
              Have questions? Reach out to us at{' '}
              {isMD ? (
                <CopyButton text="support@superteam.fun">
                  <p className="underline hover:text-slate-500">
                    support@superteam.fun
                  </p>
                </CopyButton>
              ) : (
                <a
                  href="mailto:support@superteam.fun"
                  className="underline hover:text-slate-500"
                  target="_blank"
                >
                  support@superteam.fun
                </a>
              )}
            </p>
          </div>
        </ScrollArea>
      </SideDrawerContent>
    </SideDrawer>
  );
}
