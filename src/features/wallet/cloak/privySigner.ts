'use client';

import {
  type ConnectedStandardSolanaWallet,
  useSignMessage,
  useSignTransaction,
  useWallets,
} from '@privy-io/react-auth/solana';
import {
  PublicKey,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js';
import { useMemo } from 'react';

/**
 * Wallet-adapter-shaped signer that the framework-free Cloak orchestrator
 * (`privateWithdraw.ts`) and `@cloak.dev/sdk`'s `TransactOptions` consume.
 * Adapted from cloak-pay's PrivyIdentity.tsx pattern (WS4 keystone -
 * deterministic Ed25519 signMessage, silent signing, no UI beyond Privy's
 * own modal). This file MAY be React-coupled (it wraps hooks); the
 * `CloakSigner` shape it produces is plain data/functions and is what keeps
 * every other Cloak module framework-free.
 */
export interface CloakSigner {
  readonly publicKey: PublicKey;
  signTransaction: <T extends Transaction | VersionedTransaction>(
    transaction: T,
  ) => Promise<T>;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
}

/**
 * Builds a `CloakSigner` from the connected Privy Solana embedded wallet, or
 * `null` when there isn't one yet (not authenticated, or the wallet is still
 * being silently provisioned).
 */
export function useCloakPrivySigner(): CloakSigner | null {
  const { wallets } = useWallets();
  const { signMessage } = useSignMessage();
  const { signTransaction } = useSignTransaction();

  const wallet: ConnectedStandardSolanaWallet | undefined = wallets[0];

  return useMemo<CloakSigner | null>(() => {
    if (!wallet) return null;
    return {
      publicKey: new PublicKey(wallet.address),
      signMessage: async (message: Uint8Array) =>
        (await signMessage({ message, wallet })).signature,
      signTransaction: async <T extends Transaction | VersionedTransaction>(
        transaction: T,
      ): Promise<T> => {
        const bytes =
          transaction instanceof VersionedTransaction
            ? transaction.serialize()
            : new Uint8Array(
                transaction.serialize({
                  requireAllSignatures: false,
                  verifySignatures: false,
                }),
              );
        const { signedTransaction } = await signTransaction({
          transaction: bytes,
          wallet,
        });
        return (
          transaction instanceof VersionedTransaction
            ? VersionedTransaction.deserialize(signedTransaction)
            : Transaction.from(signedTransaction)
        ) as T;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet?.address]);
}
