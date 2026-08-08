import {
  FIXED_FEE_LAMPORTS,
  NATIVE_SOL_MINT,
  VARIABLE_FEE_DENOMINATOR,
  VARIABLE_FEE_NUMERATOR,
} from '@cloak.dev/sdk';
import { PublicKey } from '@solana/web3.js';

/**
 * Framework-free config/env layer for the Cloak private-withdraw feature.
 * No React, no `window`/`localStorage`, no posthog - safe to import from a
 * plain Node script (the E2E driver) as well as from the React hook layer.
 */

// ---- Mint addresses -------------------------------------------------------

/** wSOL sentinel the SDK/program use to mean "native SOL". */
export const WSOL_MINT_ADDRESS = 'So11111111111111111111111111111111111111112';
export const USDC_MINT_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT_ADDRESS = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/** Re-export of the SDK's own constant so mint comparisons use one canonical instance. */
export const WSOL_MINT = NATIVE_SOL_MINT;
export const USDC_MINT = new PublicKey(USDC_MINT_ADDRESS);
export const USDT_MINT = new PublicKey(USDT_MINT_ADDRESS);

/** All three tokens confirmed live on mainnet for `zh1eLd6r` (Phase 0, 2026-08-07). */
export const CLOAK_SUPPORTED_MINTS: readonly PublicKey[] = [
  WSOL_MINT,
  USDC_MINT,
  USDT_MINT,
];

export function isCloakSupportedMint(mint: PublicKey): boolean {
  return CLOAK_SUPPORTED_MINTS.some((supported) => supported.equals(mint));
}

// ---- Env / feature flag ----------------------------------------------------

export interface CloakConfig {
  readonly enabled: boolean;
  readonly relayUrl: string;
  readonly programId: string;
  readonly circuitsUrl: string;
}

export function getCloakConfig(): CloakConfig {
  return {
    enabled: process.env.NEXT_PUBLIC_CLOAK_ENABLED === 'true',
    relayUrl: process.env.NEXT_PUBLIC_CLOAK_RELAY_URL ?? '',
    programId: process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID ?? '',
    circuitsUrl: process.env.NEXT_PUBLIC_CLOAK_CIRCUITS_URL ?? '',
  };
}

export function isCloakEnabled(): boolean {
  return getCloakConfig().enabled;
}

/**
 * Heuristic for `TransactOptions.useChainRootForProof`: when the relay is a
 * local/loopback address (our own dev + Node-driver stacks), read the Merkle
 * root straight from the chain instead of the relay's `/merkle-root`, since a
 * local relay's commitment_sync can lag the chain by a poll interval and
 * produce a stale root -> ProofInvalid. Not named `useChainRootForProof` (a
 * `use*`-prefixed export reads as a React hook) even though this module is
 * framework-free.
 */
export function shouldUseChainRootForProof(relayUrl: string): boolean {
  try {
    const hostname = new URL(relayUrl).hostname;
    return hostname === 'localhost' || hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

// ---- Fees -------------------------------------------------------------------

/**
 * UX estimate only - the on-chain program is the sole source of truth for
 * fees actually charged. Model corrected against the live deployed program
 * (Phase 0, 2026-08-07): native SOL withdraws pay a fixed component plus the
 * variable rate; SPL (USDC/USDT) withdraws pay the variable rate only, with
 * no fixed component (`transact_spl.rs` has an explicit comment to this
 * effect). The SDK's own `calculateFeeBigint` models the SOL-only shape, so
 * it isn't reused here for SPL amounts.
 */
export function estimateCloakFee(amountRaw: bigint, mint: PublicKey): bigint {
  const variableFee =
    (amountRaw * BigInt(VARIABLE_FEE_NUMERATOR)) /
    BigInt(VARIABLE_FEE_DENOMINATOR);
  if (mint.equals(WSOL_MINT)) {
    return BigInt(FIXED_FEE_LAMPORTS) + variableFee;
  }
  return variableFee;
}

/**
 * Advisory-only floor for how much SOL the depositor wallet should hold
 * before starting a private withdraw, to cover the shield transaction's own
 * fee (the SDK hardcodes fee-payer = depositor for deposits; the withdraw
 * leg itself is relay-sponsored). Matches the "~0.01 SOL gas" figure from
 * the Phase 0 verified facts; NOT a protocol-enforced minimum.
 */
export const GAS_HEADROOM_LAMPORTS = 10_000_000n;

// ---- Shielded balance scan --------------------------------------------------

/**
 * Bounded lookback window (in slots) for a wallet's first-ever shielded
 * balance scan (`shieldedScan.ts`'s `backfillFloorSlot`) - deliberately never
 * genesis. ~500,000 slots is on the order of a few days of mainnet history at
 * Solana's ~400-500ms slot time; every later scan resumes from the persisted
 * per-mint cursor regardless of this constant. This is a UX tradeoff, not a
 * protocol limit - a payout older than this window on a wallet's very first
 * scan would need a lower manual floor (follow-up: a "restore on new device"
 * flow with its own progress UI, per the build plan's D-note on this).
 */
export const SHIELDED_SCAN_BACKFILL_SLOTS = 500_000;
