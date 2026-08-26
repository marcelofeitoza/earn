import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  type PublicKey,
  type Transaction,
  VersionedTransaction,
} from '@solana/web3.js';
import nacl from 'tweetnacl';

import type { NoteStorageBackend } from './noteStore';
import type { PendingStore } from './pendingFlags';
import type { CloakSigner } from './privySigner';

/**
 * Shared harness for the `*.e2e.test.ts` suites: local stack config, a
 * `Keypair`-backed `CloakSigner`, and in-memory stores.
 *
 * The `CloakSigner` here is the whole reason these tests are possible without
 * a browser. `privateWithdraw.ts` / `unshieldFromStore.ts` never reference
 * Privy — they take this three-method shape — so the exact production code
 * path runs against a local keypair.
 */

export const RPC_URL = process.env.E2E_RPC_URL ?? 'http://127.0.0.1:8899';
export const RELAY_URL = process.env.E2E_RELAY_URL ?? 'http://127.0.0.1:5500';
/** Circuits matching the locally deployed program's vkey (packages/artifacts). */
export const CIRCUITS_URL =
  process.env.E2E_CIRCUITS_URL ?? 'http://127.0.0.1:8790';
export const PROGRAM_ID =
  process.env.E2E_PROGRAM_ID ?? 'zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW';

/**
 * The Cloak modules read `process.env` through `getCloakConfig()` at call
 * time, so setting these before importing anything is enough — no module
 * mocking required.
 */
export function applyLocalStackEnv(): void {
  process.env.NEXT_PUBLIC_CLOAK_ENABLED = 'true';
  process.env.NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED = 'true';
  process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = RELAY_URL;
  process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = PROGRAM_ID;
}

export function connection(): Connection {
  return new Connection(RPC_URL, 'confirmed');
}

/** Wallet-adapter-shaped signer backed by a raw `Keypair`. */
export function keypairSigner(keypair: Keypair): CloakSigner {
  return {
    publicKey: keypair.publicKey,
    signMessage: async (message: Uint8Array) =>
      nacl.sign.detached(message, keypair.secretKey),
    signTransaction: async <T extends Transaction | VersionedTransaction>(
      transaction: T,
    ): Promise<T> => {
      if (transaction instanceof VersionedTransaction) {
        transaction.sign([keypair]);
      } else {
        transaction.partialSign(keypair);
      }
      return transaction;
    },
  };
}

export function memoryPendingStore(): PendingStore & {
  dump: () => Map<string, string>;
} {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
    dump: () => map,
  };
}

export function memoryNoteStore(): NoteStorageBackend {
  const map = new Map<string, string>();
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
  };
}

/** Surfpool honours `requestAirdrop`, so funding needs no faucet keypair. */
export async function fundedKeypair(sol: number): Promise<Keypair> {
  const conn = connection();
  const keypair = Keypair.generate();
  const sig = await conn.requestAirdrop(
    keypair.publicKey,
    Math.round(sol * LAMPORTS_PER_SOL),
  );
  const bh = await conn.getLatestBlockhash('confirmed');
  await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
  return keypair;
}

export async function lamports(pubkey: PublicKey): Promise<bigint> {
  return BigInt(await connection().getBalance(pubkey, 'confirmed'));
}

/** Fails the suite early with an actionable message if the stack is not up. */
export async function assertLocalStackReachable(): Promise<void> {
  const conn = connection();
  try {
    await conn.getSlot('confirmed');
  } catch (error) {
    throw new Error(
      `Solana RPC at ${RPC_URL} is unreachable — start surfpool first (see vitest.e2e.config.ts). Cause: ${String(error)}`,
    );
  }
  const health = await fetch(`${RELAY_URL}/health`).catch((error: unknown) => {
    throw new Error(
      `Relay at ${RELAY_URL} is unreachable — start it first (see vitest.e2e.config.ts). Cause: ${String(error)}`,
    );
  });
  if (!health.ok) {
    throw new Error(`Relay at ${RELAY_URL} is unhealthy (${health.status}).`);
  }
}

/**
 * Blocks until the relay's commitment cache has absorbed every leaf currently
 * on chain for `mint`.
 *
 * The relay fills that cache from a background job, so a spend attempted
 * immediately after a deposit can build its Merkle tree from a cache that is
 * one transaction behind — which surfaces as "note index is stale" rather
 * than anything obviously timing-related. Production code tolerates this via
 * `withRelayCacheRetry`; the tests wait explicitly so a real failure is never
 * mistaken for lag.
 */
export async function waitForRelaySync(
  mintBase58: string,
  timeoutMs = 90_000,
): Promise<void> {
  // The chain's own next_index is the authority. The relay's `chain_next_index`
  // is itself derived from its sync job and can read 0/null while it is behind,
  // so trusting it would let this helper return before the relay has seen a
  // deposit that just landed — exactly the lag it is meant to absorb.
  const { getShieldPoolPDAs } = await import('@cloak.dev/sdk');
  const { PublicKey } = await import('@solana/web3.js');
  const conn = connection();
  const pdas = getShieldPoolPDAs(
    new PublicKey(PROGRAM_ID),
    new PublicKey(mintBase58),
  );
  const info = await conn.getAccountInfo(pdas.merkleTree, 'confirmed');
  if (!info) throw new Error(`Merkle tree account missing for ${mintBase58}.`);
  const chainLeaves = Number(info.data.readBigUInt64LE(32));

  const deadline = Date.now() + timeoutMs;
  let last = 'never polled';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${RELAY_URL}/commitments?mint=${mintBase58}`);
      const body = (await res.json()) as { canonical_count: number };
      last = `cache=${body.canonical_count} chain=${chainLeaves}`;
      if (body.canonical_count >= chainLeaves) return;
    } catch (error) {
      last = `poll failed: ${String(error)}`;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(
    `Relay commitment cache did not catch up within ${timeoutMs}ms (${last}).`,
  );
}
