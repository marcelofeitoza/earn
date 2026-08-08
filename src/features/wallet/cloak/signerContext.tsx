'use client';

import { createContext, type ReactNode, useContext } from 'react';

import { type CloakSigner, useCloakPrivySigner } from './privySigner';

/**
 * Dependency-injection seam for `CloakSigner`. Every Cloak-consuming
 * component/hook calls `useCloakSigner()` instead of `useCloakPrivySigner()`
 * directly. With no `CloakSignerProvider` above it in the tree - the
 * production tree, and every existing withdraw view today -
 * `useCloakSigner()` falls straight through to the real Privy-backed signer,
 * byte-for-byte the same value `useCloakPrivySigner()` already returned. A
 * `CloakSignerProvider value={mockSigner}` inserted only in a dev/test tree
 * (e.g. `cloak-harness.tsx`) overrides it without touching any consuming
 * component's internals.
 *
 * `NOT_OVERRIDDEN` (rather than `undefined`) is the "no provider above"
 * sentinel so a provider can legitimately pass `value={null}` (signer not
 * ready yet) and still be distinguished from "not overridden at all".
 */

const NOT_OVERRIDDEN = Symbol('cloak-signer-not-overridden');

const CloakSignerContext = createContext<
  CloakSigner | null | typeof NOT_OVERRIDDEN
>(NOT_OVERRIDDEN);

export function CloakSignerProvider({
  value,
  children,
}: {
  value: CloakSigner | null;
  children: ReactNode;
}) {
  return (
    <CloakSignerContext.Provider value={value}>
      {children}
    </CloakSignerContext.Provider>
  );
}

/**
 * Resolves to `override` when a `CloakSignerProvider` is present above the
 * caller, otherwise to the real `useCloakPrivySigner()`. The real hook is
 * always called (hooks can't be conditional) - harmless even when
 * overridden, since it only reads Privy's `useWallets`/`useSignMessage`/
 * `useSignTransaction`, which are safe to call anywhere `<PrivyProvider>`
 * wraps the tree (true for every page in this app).
 */
export function useCloakSigner(): CloakSigner | null {
  const override = useContext(CloakSignerContext);
  const real = useCloakPrivySigner();
  return override === NOT_OVERRIDDEN ? real : override;
}
