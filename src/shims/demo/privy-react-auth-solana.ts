/**
 * Offline stand-in for `@privy-io/react-auth/solana` (demo only — see
 * `./privy-react-auth.tsx`).
 *
 * Returns no wallets on purpose. `useCloakPrivySigner()` then yields `null`,
 * and `useCloakSigner()` falls through to the demo's `CloakSignerProvider`
 * override — the local keypair that actually signs. Returning a fake wallet
 * here would shadow that and leave the demo unable to sign at all.
 */
export function useWallets() {
  return { wallets: [] as unknown[], ready: true };
}

export function useSignMessage() {
  return {
    signMessage: async () => {
      throw new Error(
        'Demo build: signing goes through CloakSignerProvider, not Privy.',
      );
    },
  };
}

export function useSignTransaction() {
  return {
    signTransaction: async () => {
      throw new Error(
        'Demo build: signing goes through CloakSignerProvider, not Privy.',
      );
    },
  };
}

/**
 * Shape-only stand-in for Privy's connected-wallet type. `useWallets` above
 * returns none, so no value of this type is ever produced in the demo.
 */
export interface ConnectedStandardSolanaWallet {
  address: string;
}

/**
 * Earn's PUBLIC withdraw path uses this. The demo deliberately does not
 * implement it: a public transfer is not what this demo is for, and silently
 * doing nothing would look like a broken button. The private path — the one
 * being demonstrated — signs through `CloakSignerProvider` instead.
 */
export function useSignAndSendTransaction() {
  return {
    signAndSendTransaction: async () => {
      throw new Error(
        'Public withdrawals are disabled in the Cloak demo. Turn on "Withdraw privately via Cloak" to use the flow this demo exercises.',
      );
    },
  };
}
