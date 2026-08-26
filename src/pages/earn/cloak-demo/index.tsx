import { Connection } from '@solana/web3.js';
import { Gift, Search, Sparkles, Wallet } from 'lucide-react';
import Head from 'next/head';
import { useMemo, useState } from 'react';

import { LocalImage } from '@/components/ui/local-image';
import { cn } from '@/utils/cn';

import {
  cloakRpcEndpoint,
  cloakRpcWsEndpoint,
} from '@/features/wallet/cloak/config';
import { CloakSignerProvider } from '@/features/wallet/cloak/signerContext';
import { useDemoAssets } from '@/features/wallet/cloak/demo/useDemoAssets';
import { useDemoSigner } from '@/features/wallet/cloak/demo/useDemoSigner';
import { useDemoQuerySeed } from '@/features/wallet/cloak/demo/useDemoQuerySeed';
import { DemoStackPanel } from '@/features/wallet/cloak/demo/DemoStackPanel';
import { WalletDrawer } from '@/features/wallet/components/WalletDrawer';

/**
 * Cloak private-withdrawal demo, rendered inside Earn's own UI.
 *
 * This is not a mockup of Earn - it renders Earn's real `WalletDrawer`, its
 * real withdraw flow, and its real design system. Only the three things a
 * local demo cannot have are substituted:
 *
 *   - the database (this page never touches Prisma; the surrounding listings
 *     are static and clearly labelled sample data),
 *   - the wallet-assets API (balances are read live from the local validator),
 *   - the Privy embedded wallet (a local keypair in `localStorage`, because v3's
 *     relay authenticates private intake from a raw secret key that Privy does
 *     not expose - see `buildTransactOptions`).
 *
 * Everything inside the drawer is the production code path, signing and
 * settling real transactions against the local v3 stack.
 */

const NAV = ['Bounties', 'Projects', 'Grants'];

const SAMPLE_BOUNTIES = [
  {
    title: 'Integrate Cloak private payouts into Earn',
    sponsor: 'Cloak',
    amount: '8,000',
    token: 'USDC',
    due: 'Due in 13d',
    comments: 16,
    featured: true,
    tint: 'from-indigo-500 to-violet-600',
    initials: 'CL',
  },
  {
    title: 'Solana Summit Content Bounty: best summit recap',
    sponsor: 'Superteam Balkan',
    amount: '10k',
    token: 'USDC',
    due: 'Due in 16d',
    comments: 25,
    featured: true,
    tint: 'from-sky-500 to-blue-600',
    initials: 'SB',
  },
  {
    title: 'Design a privacy-first payout experience',
    sponsor: 'Superteam Design',
    amount: '500',
    token: 'USDC',
    due: 'Due in 15d',
    comments: 4,
    featured: false,
    tint: 'from-emerald-400 to-teal-600',
    initials: 'SD',
  },
];

export default function CloakDemoPage() {
  const [walletOpen, setWalletOpen] = useState(false);
  const { signer, keypair, reset } = useDemoSigner();

  const connection = useMemo(
    () =>
      new Connection(cloakRpcEndpoint(), {
        commitment: 'confirmed',
        wsEndpoint: cloakRpcWsEndpoint(),
      }),
    [],
  );
  const assets = useDemoAssets(connection, keypair?.publicKey ?? null);
  // Fills the cache the drawer's chrome reads (user + activity) so those
  // components render their real path instead of skeletons over an API that
  // needs a database.
  useDemoQuerySeed(keypair?.publicKey ?? null);
  const totalUsd = assets.tokens.reduce((sum, t) => sum + (t.usdValue || 0), 0);

  return (
    <CloakSignerProvider value={signer}>
      <Head>
        <title>Cloak × Earn — private withdrawals demo</title>
      </Head>

      <div className="min-h-screen bg-white">
        {/* Announcement strip — Earn's own treatment. */}
        <div className="w-full bg-slate-950">
          <div className="mx-auto flex max-w-7xl items-center justify-center px-4 py-2 text-center">
            <span className="font-mono text-[8px] tracking-[0.2em] text-white uppercase sm:text-[10px]">
              Local demo · private withdrawals settle on a real Cloak v3 program
            </span>
          </div>
        </div>

        {/* Header */}
        <header className="sticky top-0 z-40 border-b border-slate-200 bg-white">
          <div className="mx-auto flex h-14 max-w-7xl items-center gap-6 px-4 sm:px-6">
            <div className="flex items-center gap-3">
              <LocalImage
                className="h-[1.4rem] object-contain"
                alt="Superteam Earn"
                src="/assets/logo.svg"
              />
            </div>
            <div className="hidden h-6 w-px bg-slate-200 md:block" />
            <nav className="hidden items-center gap-6 md:flex">
              {NAV.map((item) => (
                <span
                  key={item}
                  className="cursor-default text-sm font-medium text-slate-500"
                >
                  {item}
                </span>
              ))}
              <span className="flex cursor-default items-center gap-1 text-sm font-semibold text-slate-800">
                <Sparkles className="h-3.5 w-3.5" />
                PRO
              </span>
            </nav>
            <button
              type="button"
              className="hidden h-8 w-8 items-center justify-center rounded-md border border-slate-200 text-slate-500 md:flex"
              aria-label="Search"
            >
              <Search className="h-4 w-4" />
            </button>

            <div className="ml-auto flex items-center gap-3">
              <span className="hidden items-center gap-1.5 rounded-md bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700 lg:flex">
                <Gift className="h-3.5 w-3.5" />
                Get Free Credits
              </span>

              {/* The wallet pill — the drawer entry point, exactly as in Earn. */}
              <button
                type="button"
                onClick={() => setWalletOpen(true)}
                className="relative flex items-center gap-1.5 rounded-md px-2 py-1.5 text-slate-600 transition-colors hover:bg-slate-100"
                aria-label="Open wallet"
              >
                <Wallet className="h-5 w-5" />
                <span className="absolute -top-1 left-4 rounded-full bg-emerald-500 px-1.5 py-px text-[10px] font-semibold text-white">
                  ${Math.round(totalUsd)}
                </span>
              </button>

              <div className="flex items-center gap-2">
                <div className="h-7 w-7 rounded-full bg-gradient-to-br from-violet-400 to-indigo-500" />
                <span className="hidden text-sm font-medium text-slate-700 sm:inline">
                  Demo
                </span>
              </div>
            </div>
          </div>
        </header>

        <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[1fr_320px]">
          <div>
            {/* Welcome card */}
            <div className="flex flex-col gap-4 rounded-lg bg-slate-900 px-6 py-5 text-white sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-lg font-semibold">Welcome back, Demo</p>
                <p className="text-sm text-slate-300">
                  We&apos;re so glad to have you on Earn
                </p>
              </div>
              <div className="flex gap-8">
                {[
                  ['$3K', 'Total Earned'],
                  ['8', 'Participated'],
                  ['2', 'Won'],
                ].map(([v, l]) => (
                  <div key={l}>
                    <p className="text-lg font-semibold">{v}</p>
                    <p className="text-xs text-slate-400">{l}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-6 flex items-center justify-between border-b pb-2">
              <div className="flex items-center gap-5">
                <h2 className="text-base font-semibold text-slate-900">
                  Browse Opportunities
                </h2>
                {['All', 'Bounties', 'Projects'].map((t, i) => (
                  <span
                    key={t}
                    className={cn(
                      'cursor-default pb-2 text-sm',
                      i === 0
                        ? 'border-b-2 border-slate-800 font-medium text-slate-800'
                        : 'text-slate-500',
                    )}
                  >
                    {t}
                  </span>
                ))}
              </div>
              <span className="text-xs text-slate-500">Sample data</span>
            </div>

            <ul className="mt-2 divide-y divide-slate-100">
              {SAMPLE_BOUNTIES.map((b) => (
                <li key={b.title} className="flex items-center gap-4 py-4">
                  <div
                    className={cn(
                      'flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-gradient-to-br text-sm font-bold text-white',
                      b.tint,
                    )}
                  >
                    {b.initials}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-slate-900">
                      {b.title}
                    </p>
                    <p className="text-xs text-slate-500">{b.sponsor}</p>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                      <span>Bounty</span>
                      <span>|</span>
                      <span>{b.due}</span>
                      <span>|</span>
                      <span>{b.comments}</span>
                      {b.featured && (
                        <>
                          <span>|</span>
                          <span className="font-semibold text-amber-500">
                            ★ FEATURED
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-1.5">
                    <span className="text-sm font-semibold text-slate-900">
                      {b.amount}
                    </span>
                    <span className="text-sm text-slate-400">{b.token}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          <aside className="space-y-4">
            <DemoStackPanel
              connection={connection}
              wallet={keypair?.publicKey ?? null}
              assets={assets}
              onOpenWallet={() => setWalletOpen(true)}
              onReset={reset}
            />
          </aside>
        </main>

        <WalletDrawer
          isOpen={walletOpen}
          onClose={() => {
            setWalletOpen(false);
            assets.refresh();
          }}
          tokens={assets.tokens}
          isLoading={assets.isLoading}
          error={assets.error}
        />
      </div>
    </CloakSignerProvider>
  );
}
