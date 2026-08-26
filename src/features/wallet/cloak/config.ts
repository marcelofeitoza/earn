import { PublicKey } from '@solana/web3.js';

/**
 * Framework-free config/env layer for the Cloak private-withdraw feature.
 * No React, no `window`/`localStorage`, no posthog - safe to import from a
 * plain Node script as well as from the React hook layer.
 *
 * ⚠️ This module MUST NOT import `@cloak.dev/sdk` (directly or transitively).
 * It is imported eagerly by always-mounted components (`WalletDrawer`,
 * `WithdrawForm`), so an SDK import here pulls snarkjs/ffjavascript/circomlibjs
 * (~112KB gzipped) into the bundle of every page for every visitor, whether or
 * not the feature flag is on. The four SDK constants this module needs are
 * therefore mirrored below and checked against the real SDK values at runtime
 * by `assertCloakSdkConstants()` (`sdkConstants.ts`), which the SDK-loading
 * code paths call once the SDK is already in memory.
 */

// ---- Mint addresses -------------------------------------------------------

/** wSOL sentinel the SDK/program use to mean "native SOL". */
export const WSOL_MINT_ADDRESS = 'So11111111111111111111111111111111111111112';
const USDC_MINT_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT_ADDRESS = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/** Local mirror of the SDK's `NATIVE_SOL_MINT` - see the module note above. */
export const WSOL_MINT = new PublicKey(WSOL_MINT_ADDRESS);
const USDC_MINT = new PublicKey(USDC_MINT_ADDRESS);
const USDT_MINT = new PublicKey(USDT_MINT_ADDRESS);

/** All three tokens confirmed live on mainnet for `zh1eLd6r` (Phase 0, 2026-08-07). */
export const CLOAK_SUPPORTED_MINTS: readonly PublicKey[] = [
  WSOL_MINT,
  USDC_MINT,
  USDT_MINT,
];

export function isCloakSupportedMint(mint: PublicKey): boolean {
  return CLOAK_SUPPORTED_MINTS.some((supported) => supported.equals(mint));
}

// ---- Mirrored protocol constants (v3 / ceremony-2026-08-07) -----------------
//
// These mirror `shield-pool/src/constants.rs` on the v3 release line. They are
// mirrored rather than imported because this module must stay free of
// `@cloak.dev/sdk` (see the module note above) - and because the SDK only
// exports the SOL-pool half of them.
//
// ⚠️ v3 made fees PER-POOL CONFIGURABLE (`PoolConfig`, created by the v3
// migration). The values below are the protocol DEFAULTS the pools are
// initialised with, so every number this module produces is an estimate for
// display and for a cheap client-side guard - never a settlement figure. The
// on-chain `FeeConfig` is the only authority, and the SDK exposes no reader
// for it, so a pool re-configured away from these defaults will disagree.

/** Default fixed fee on a native SOL pool: 0.005 SOL. */
export const FIXED_FEE_LAMPORTS = 5_000_000n;
/**
 * Default fixed fee on the supported 6-decimal SPL stable pools (USDC/USDT):
 * 0.45 tokens.
 *
 * ⚠️ This exists. An earlier revision of this file charged SPL the variable
 * rate ONLY, on the belief that SPL pools had no fixed component. That was
 * wrong against v3: `FeeConfig::calculate_total_fee` is
 * `fixed_fee_amount + variable_fee(amount)` for every pool kind, and SPL pools
 * are initialised with this non-zero default. Omitting it understated every
 * USDC withdrawal by 0.45 USDC and let `isCloakAmountAboveFee` admit amounts
 * the chain rejects.
 */
export const DEFAULT_SPL_FIXED_FEE_RAW_UNITS = 450_000n;
/** Variable fee: 3/1000 = 0.3%, applied on every pool kind. */
export const VARIABLE_FEE_NUMERATOR = 3n;
export const VARIABLE_FEE_DENOMINATOR = 1000n;
/** Minimum deposit on a native SOL pool: 0.01 SOL. */
export const MIN_DEPOSIT_LAMPORTS = 10_000_000n;
/** Minimum deposit on a 6-decimal SPL stable pool: 1.00 token. */
export const MIN_DEPOSIT_SPL_BASE_UNITS = 1_000_000n;

// ---- Env / feature flag ----------------------------------------------------

export interface CloakConfig {
  readonly enabled: boolean;
  readonly privateBalanceEnabled: boolean;
  readonly relayUrl: string;
  readonly programId: string;
  readonly circuitsUrl: string;
}

/**
 * Reasons a `NEXT_PUBLIC_CLOAK_ENABLED=true` deployment is still not usable.
 * Surfacing these as a list (rather than throwing deep inside a `new
 * PublicKey('')`) is what keeps a half-configured environment from showing
 * users "Invalid public key input" on every wallet-drawer open.
 */
export type CloakConfigProblem =
  | 'missing-relay-url'
  | 'invalid-relay-url'
  | 'missing-program-id'
  | 'invalid-program-id'
  | 'invalid-circuits-url';

function readRawConfig(): CloakConfig {
  return {
    enabled: process.env.NEXT_PUBLIC_CLOAK_ENABLED === 'true',
    privateBalanceEnabled:
      process.env.NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED === 'true',
    relayUrl: process.env.NEXT_PUBLIC_CLOAK_RELAY_URL ?? '',
    programId: process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID ?? '',
    circuitsUrl: process.env.NEXT_PUBLIC_CLOAK_CIRCUITS_URL ?? '',
  };
}

/** Everything wrong with the current env, ignoring whether the flag is on. */
export function cloakConfigProblems(
  config: CloakConfig = readRawConfig(),
): readonly CloakConfigProblem[] {
  const problems: CloakConfigProblem[] = [];

  if (!config.relayUrl) {
    problems.push('missing-relay-url');
  } else {
    try {
      new URL(config.relayUrl);
    } catch {
      problems.push('invalid-relay-url');
    }
  }

  if (!config.programId) {
    problems.push('missing-program-id');
  } else {
    try {
      new PublicKey(config.programId);
    } catch {
      problems.push('invalid-program-id');
    }
  }

  if (config.circuitsUrl) {
    try {
      new URL(config.circuitsUrl);
    } catch {
      problems.push('invalid-circuits-url');
    }
  }

  return problems;
}

let warnedAboutConfig = false;

export function getCloakConfig(): CloakConfig {
  return readRawConfig();
}

/**
 * True only when the flag is on AND the env is complete enough to actually
 * run a private withdraw. A misconfigured deploy stays silently off (with one
 * dev-console warning) instead of rendering Cloak UI that throws on use.
 */
export function isCloakEnabled(): boolean {
  const config = readRawConfig();
  if (!config.enabled) return false;

  const problems = cloakConfigProblems(config);
  if (problems.length === 0) return true;

  if (!warnedAboutConfig && process.env.NODE_ENV !== 'production') {
    warnedAboutConfig = true;
    console.warn(
      `[cloak] NEXT_PUBLIC_CLOAK_ENABLED=true but the feature is disabled because of: ${problems.join(', ')}.`,
    );
  }
  return false;
}

/**
 * The winner-side "Private balance" section (shielded-note scan + unshield) is
 * behind its OWN flag on top of `isCloakEnabled()`, because it is only
 * meaningful once something actually deposits recipient-directed notes for a
 * winner. `sponsorShield.ts`'s `sponsorShieldToWinner` is that ingress and has
 * no caller in this repo yet, so with this flag off the drawer does not render
 * a section that can never be anything but empty, and does not spend RPC
 * budget scanning for notes nothing produces. See `CLOAK_MERGE_CHECKLIST.md`.
 */
export function isCloakPrivateBalanceEnabled(): boolean {
  return isCloakEnabled() && readRawConfig().privateBalanceEnabled;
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

/**
 * Re-exported so the Cloak modules keep one import surface. The helpers
 * themselves are not Cloak-specific — see `wallet/utils/rpcEndpoint`.
 */
export {
  rpcEndpoint as cloakRpcEndpoint,
  rpcWsEndpoint as cloakRpcWsEndpoint,
} from '../utils/rpcEndpoint';

// ---- Fees -------------------------------------------------------------------

/**
 * UX estimate only - the on-chain program is the sole source of truth for fees
 * actually charged, and since v3 each pool carries its own `FeeConfig`.
 *
 * Model (v3, `FeeConfig::calculate_total_fee`): EVERY pool kind charges
 * `fixed + variable`. Only the fixed component's size differs by pool kind -
 * 0.005 SOL on the native pool, 0.45 tokens on the 6-decimal SPL stables.
 * This is a correction: the previous model charged SPL nothing fixed.
 */
export function estimateCloakFee(amountRaw: bigint, mint: PublicKey): bigint {
  const variableFee =
    (amountRaw * VARIABLE_FEE_NUMERATOR) / VARIABLE_FEE_DENOMINATOR;
  return fixedFeeFor(mint) + variableFee;
}

/** The default fixed fee component for a mint's pool kind. */
export function fixedFeeFor(mint: PublicKey): bigint {
  return mint.equals(WSOL_MINT)
    ? FIXED_FEE_LAMPORTS
    : DEFAULT_SPL_FIXED_FEE_RAW_UNITS;
}

/**
 * The protocol's minimum deposit for a mint's pool kind. Native SOL and the
 * 6-decimal SPL stables have different floors, and both are enforced on chain -
 * checking only the SOL one (as an earlier revision did) let a sub-minimum
 * USDC shield through to fail at the program.
 */
export function minDepositFor(mint: PublicKey): bigint {
  return mint.equals(WSOL_MINT)
    ? MIN_DEPOSIT_LAMPORTS
    : MIN_DEPOSIT_SPL_BASE_UNITS;
}

/**
 * What the recipient actually receives for an `amountRaw` withdraw, after the
 * protocol fee is taken out of the amount released from the pool. Clamped at
 * zero: the fee can exceed a small amount outright (the fixed component alone
 * is 0.005 SOL / 0.45 tokens), which is the case `isCloakAmountAboveFee`
 * rejects.
 */
export function estimateCloakNetAmount(
  amountRaw: bigint,
  mint: PublicKey,
): bigint {
  const net = amountRaw - estimateCloakFee(amountRaw, mint);
  return net > 0n ? net : 0n;
}

/**
 * Mirrors the program's own "is this withdrawable" guard, using the per-mint
 * fee model above. A withdraw whose fee meets or exceeds the amount leaves the
 * recipient nothing and is rejected on chain, so both withdraw paths preflight
 * on this.
 *
 * Now materially stricter for SPL than the previous revision: with the 0.45
 * token fixed component included, small USDC withdrawals that used to pass
 * this check are correctly rejected.
 */
export function isCloakAmountAboveFee(
  amountRaw: bigint,
  mint: PublicKey,
): boolean {
  return amountRaw > estimateCloakFee(amountRaw, mint);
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
 * Minimum gap between two automatic (drawer-open) shielded scans for the same
 * session. A scan is a multi-thousand-RPC-call operation, so re-opening the
 * drawer repeatedly must not re-trigger it; the manual "Refresh" button
 * bypasses this throttle. Cached balances render immediately either way.
 */
export const SHIELDED_SCAN_THROTTLE_MS = 5 * 60 * 1000;
