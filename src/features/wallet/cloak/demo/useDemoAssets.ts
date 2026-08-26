'use client';

import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { addTokenToList } from '@/constants/tokenList';

import { type TokenAsset } from '../../types/TokenAsset';

/**
 * Live public balances for the demo wallet, read straight from the local
 * validator - not fixtures.
 *
 * The demo has no database and no wallet-assets API (both need Prisma), so this
 * replaces `tokenAssetsQuery`. It reads the chain instead of inventing numbers,
 * which matters: the whole point of the demo is watching a real balance move
 * when a real private withdrawal settles.
 *
 * Token metadata is seeded through `addTokenToList` rather than `/api/tokens`,
 * so `useTokenLookup` resolves icons and decimals exactly as it does in
 * production.
 */

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM = new PublicKey(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
);

/** Indicative prices: the demo has no price feed, and a fabricated one would be worse. */
const DEMO_USD = { SOL: 150, USDC: 1, USDT: 1 } as const;

const DEMO_TOKENS = [
  {
    tokenName: 'USD Coin',
    tokenSymbol: 'USDC',
    mintAddress: USDC_MINT,
    icon: '/assets/tokens/usdc.svg',
    decimals: 6,
    isVerifiedOnJupiter: true,
  },
  {
    tokenName: 'Solana',
    tokenSymbol: 'SOL',
    mintAddress: WSOL_MINT,
    icon: '/assets/tokens/sol.svg',
    decimals: 9,
    isVerifiedOnJupiter: true,
  },
  {
    tokenName: 'Tether',
    tokenSymbol: 'USDT',
    mintAddress: USDT_MINT,
    icon: '/assets/tokens/usdt.svg',
    decimals: 6,
    isVerifiedOnJupiter: true,
  },
];

export interface DemoAssets {
  readonly tokens: TokenAsset[];
  readonly isLoading: boolean;
  readonly error: Error | null;
  refresh: () => void;
}

export function useDemoAssets(
  connection: Connection,
  owner: PublicKey | null,
): DemoAssets {
  const [tokens, setTokens] = useState<TokenAsset[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    for (const token of DEMO_TOKENS) addTokenToList({ ...token });
  }, []);

  const meta = useMemo(
    () => new Map(DEMO_TOKENS.map((t) => [t.mintAddress, t])),
    [],
  );

  useEffect(() => {
    if (!owner) return;
    let cancelled = false;
    (async () => {
      try {
        setError(null);
        const [lamports, parsed] = await Promise.all([
          connection.getBalance(owner, 'confirmed'),
          connection.getParsedTokenAccountsByOwner(
            owner,
            { programId: TOKEN_PROGRAM },
            'confirmed',
          ),
        ]);

        const next: TokenAsset[] = [];
        const sol = lamports / LAMPORTS_PER_SOL;
        if (sol > 0) {
          const m = meta.get(WSOL_MINT)!;
          next.push({
            tokenAddress: WSOL_MINT,
            tokenSymbol: m.tokenSymbol,
            tokenName: m.tokenName,
            tokenImg: m.icon,
            amount: sol,
            usdValue: sol * DEMO_USD.SOL,
          });
        }
        for (const { account } of parsed.value) {
          const info = account.data.parsed?.info;
          const mint: string | undefined = info?.mint;
          const amount: number = info?.tokenAmount?.uiAmount ?? 0;
          const m = mint ? meta.get(mint) : undefined;
          if (!m || amount <= 0) continue;
          next.push({
            tokenAddress: m.mintAddress,
            tokenSymbol: m.tokenSymbol,
            tokenName: m.tokenName,
            tokenImg: m.icon,
            amount,
            usdValue:
              amount *
              (DEMO_USD[m.tokenSymbol as keyof typeof DEMO_USD] ?? 0),
          });
        }
        // Stablecoins first, matching how a payout wallet actually reads.
        next.sort((a, b) => b.usdValue - a.usdValue);
        if (!cancelled) setTokens(next);
      } catch (caught) {
        if (!cancelled) {
          setError(
            caught instanceof Error ? caught : new Error(String(caught)),
          );
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connection, owner, meta, tick]);

  const refresh = useCallback(() => setTick((n) => n + 1), []);
  return { tokens, isLoading, error, refresh };
}
