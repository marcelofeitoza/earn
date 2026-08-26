'use client';

import {
  Keypair,
  type Transaction,
  type VersionedTransaction,
} from '@solana/web3.js';
import nacl from 'tweetnacl';
import { useEffect, useMemo, useState } from 'react';

import { type CloakSigner } from '../privySigner';

/**
 * A demo wallet backed by a local `Keypair` held in `localStorage`.
 *
 * It stands in for Privy only because a self-contained local demo cannot hold a
 * Privy app id - not because it can do anything Privy cannot. The keypair stays
 * inside this closure and the `CloakSigner` it returns exposes exactly what a
 * Privy embedded wallet exposes: `signMessage` and `signTransaction`, no raw
 * key. Every transaction the demo shows is genuinely signed, proven and settled
 * on chain, through the same code path production would take.
 *
 * The key is generated once and persisted, so a reload keeps the same wallet -
 * and therefore the same deterministic Cloak identity and the same shielded
 * notes. Nothing here is a mock: it signs with the same primitives the app does.
 */
const STORAGE_KEY = 'cloak:demo:wallet';

function loadOrCreateKeypair(): Keypair {
  if (typeof window === 'undefined') return Keypair.generate();
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      return Keypair.fromSecretKey(new Uint8Array(JSON.parse(stored)));
    }
  } catch {
    // Corrupt entry - fall through and mint a fresh wallet.
  }
  const keypair = Keypair.generate();
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(Array.from(keypair.secretKey)),
    );
  } catch {
    // Private window / storage disabled: the demo still works for this session.
  }
  return keypair;
}

export interface DemoWallet {
  readonly signer: CloakSigner | null;
  readonly keypair: Keypair | null;
  reset: () => void;
}

export function useDemoSigner(): DemoWallet {
  // Generated on the client only: doing it during render would produce a
  // different key on the server and hydrate mismatched.
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  useEffect(() => setKeypair(loadOrCreateKeypair()), []);

  const signer = useMemo<CloakSigner | null>(() => {
    if (!keypair) return null;
    return {
      publicKey: keypair.publicKey,
      // The keypair stays in this closure. `CloakSigner` has no raw-key
      // member at all, so the demo cannot take a path production could not.
      signMessage: async (message: Uint8Array) =>
        nacl.sign.detached(message, keypair.secretKey),
      signTransaction: async <T extends Transaction | VersionedTransaction>(
        transaction: T,
      ): Promise<T> => {
        if ('version' in transaction) {
          (transaction as VersionedTransaction).sign([keypair]);
        } else {
          (transaction as Transaction).partialSign(keypair);
        }
        return transaction;
      },
    };
  }, [keypair]);

  return {
    signer,
    keypair,
    reset: () => {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
        // The shielded-note store and any pending records are keyed by wallet
        // address, so they are orphaned by a reset rather than reused.
        for (const key of Object.keys(window.localStorage)) {
          if (key.startsWith('cloak:')) window.localStorage.removeItem(key);
        }
      } catch {
        /* nothing to clear */
      }
      window.location.reload();
    },
  };
}
