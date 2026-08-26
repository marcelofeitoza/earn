/**
 * Offline stand-in for `@privy-io/react-auth`, used ONLY by the Cloak demo.
 *
 * `PrivyProvider` refuses to initialise without a valid Privy app id, which a
 * self-contained local demo cannot have. Aliasing the module (see
 * `next.config.ts`, gated on `NEXT_PUBLIC_CLOAK_DEMO=1`) is what lets the demo
 * render Earn's REAL components — `WalletDrawer`, the withdraw flow, the whole
 * design system — with nothing forked or reimplemented for presentation.
 *
 * The demo's actual signer is a local keypair injected through
 * `CloakSignerProvider`, so nothing here needs to sign: these hooks only have
 * to satisfy the peripheral MFA/auth reads in Earn's chrome.
 *
 * ⚠️ Never enable this outside the demo. It reports an authenticated user with
 * no MFA and cannot sign anything.
 */
import { type ReactNode } from 'react';

export function PrivyProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/**
 * `authenticated: true` so Earn's chrome renders its signed-in state; `user`
 * carries an empty `mfaMethods` so the drawer's MFA nudge takes its
 * already-enrolled branch instead of blocking the withdraw button.
 */
export function usePrivy() {
  return {
    ready: true,
    authenticated: true,
    user: { id: 'cloak-demo', mfaMethods: ['demo'] as string[] },
    login: () => undefined,
    logout: async () => undefined,
    createWallet: async () => undefined,
    connectWallet: () => undefined,
    getAccessToken: async () => null,
  };
}

export function useMfaEnrollment() {
  return { showMfaEnrollmentModal: () => undefined };
}

export function useLogin() {
  return { login: () => undefined };
}

export function useLogout() {
  return { logout: async () => undefined };
}

/** Earn's API client reads this for its auth header; the demo calls no API. */
export async function getAccessToken(): Promise<string | null> {
  return null;
}

export function useLoginWithEmail() {
  return {
    sendCode: async () => undefined,
    loginWithCode: async () => undefined,
    state: { status: 'initial' as const },
  };
}

export function useLoginWithOAuth() {
  return {
    initOAuth: async () => undefined,
    state: { status: 'initial' as const },
  };
}
