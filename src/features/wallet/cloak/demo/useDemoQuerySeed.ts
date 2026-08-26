'use client';

import { useQueryClient } from '@tanstack/react-query';
import { type PublicKey } from '@solana/web3.js';
import { useEffect } from 'react';

import { type TokenActivity } from '../../types/TokenActivity';

/**
 * Seeds the react-query cache the wallet drawer reads from.
 *
 * The drawer's chrome — the "<name>'s Wallet" title, the copyable address, the
 * activity list — comes from `/api/user/` and `/api/wallet/activity`, both of
 * which need Prisma. Rather than fork the drawer or leave it rendering
 * "undefined's Wallet" over three permanent skeletons, the demo writes the
 * cache entries those components already read. They render their real code
 * path against real-shaped data.
 *
 * Only the surrounding chrome is seeded. Balances come from the chain, and
 * everything inside the Cloak flow is live.
 */

const USER_QUERY_KEY = ['user'];
const ACTIVITY_QUERY_KEY = ['wallet', 'activity'];

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Illustrative payout history, so the drawer is not three empty skeletons. */
function sampleActivity(counterparty: string): TokenActivity[] {
  const hour = 60 * 60 * 1000;
  return [
    {
      type: 'Credited',
      amount: 500,
      usdValue: 500,
      counterpartyAddress: counterparty,
      tokenAddress: USDC,
      tokenSymbol: 'USDC',
      tokenImg: '/assets/tokens/usdc.svg',
      timestamp: Date.now() - 2 * hour,
      signature: 'DemoCredit1111111111111111111111111111111111',
    },
    {
      type: 'Credited',
      amount: 250,
      usdValue: 250,
      counterpartyAddress: counterparty,
      tokenAddress: USDC,
      tokenSymbol: 'USDC',
      tokenImg: '/assets/tokens/usdc.svg',
      timestamp: Date.now() - 30 * hour,
      signature: 'DemoCredit2222222222222222222222222222222222',
    },
  ];
}

export function useDemoQuerySeed(wallet: PublicKey | null) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!wallet) return;
    const address = wallet.toBase58();

    queryClient.setQueryData(USER_QUERY_KEY, {
      id: 'cloak-demo-user',
      firstName: 'Demo',
      lastName: 'Winner',
      email: 'demo@cloak.local',
      walletAddress: address,
      isTalentFilled: true,
      photo: null,
    });

    queryClient.setQueryData(ACTIVITY_QUERY_KEY, sampleActivity(address));
  }, [queryClient, wallet]);
}
