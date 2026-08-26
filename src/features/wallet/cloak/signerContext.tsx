'use client';

import { createContext, type ReactNode, useContext } from 'react';

import { type CloakSigner, useCloakPrivySigner } from './privySigner';

/**
 * Dependency-injection seam for `CloakSigner`. Every Cloak-consuming hook calls
 * `useCloakSigner()` rather than `useCloakPrivySigner()` directly.
 *
 * With no `CloakSignerProvider` above it - the production tree - this falls
 * straight through to the real Privy-backed signer, byte-for-byte the value
 * `useCloakPrivySigner()` returns. A provider inserted only in a demo or test
 * tree overrides it without any consuming component knowing.
 *
 * `NOT_OVERRIDDEN` (rather than `undefined`) is the "no provider above"
 * sentinel, so a provider can legitimately pass `value={null}` ("signer not
 * ready yet") and still be distinguishable from "not overridden at all".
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

export function useCloakSigner(): CloakSigner | null {
  const override = useContext(CloakSignerContext);
  // The real hook is always called - hooks cannot be conditional. Harmless
  // when overridden: it only reads Privy's own hooks, which are safe anywhere
  // `<PrivyProvider>` wraps the tree.
  const real = useCloakPrivySigner();
  return override === NOT_OVERRIDDEN ? real : override;
}
