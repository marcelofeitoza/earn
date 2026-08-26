import { PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';

import {
  CLOAK_SUPPORTED_MINTS,
  DEFAULT_SPL_FIXED_FEE_RAW_UNITS,
  estimateCloakFee,
  FIXED_FEE_LAMPORTS,
  fixedFeeFor,
  VARIABLE_FEE_DENOMINATOR,
  VARIABLE_FEE_NUMERATOR,
  WSOL_MINT,
} from './config';

/**
 * Checks the fee constants mirrored in `config.ts` against the LIVE mainnet
 * `PoolConfig` accounts.
 *
 * This closes the coverage gap `sdkConstants.ts` cannot: the SDK exports only
 * the native-SOL half of the fee model, so `DEFAULT_SPL_FIXED_FEE_RAW_UNITS`
 * had no automated check behind it and a drift would silently mis-price every
 * USDC withdrawal. v3 stores each pool's `FeeConfig` on chain, so the real
 * numbers are readable — and the chain is the only authority that matters,
 * since v3 made fees per-pool configurable rather than compile-time constants.
 *
 * Read-only, unauthenticated, and independent of the local stack: it needs
 * nothing but a mainnet RPC. Lives in the e2e suite because it does hit the
 * network, so `pnpm test` stays hermetic.
 *
 * A failure here means one of two things, and both matter: either the mirrors
 * drifted from the protocol defaults, or an admin re-configured a live pool
 * away from them. Either way the UI's fee estimate is wrong until it is
 * reconciled.
 */

const RPC = process.env.E2E_MAINNET_RPC ?? 'https://api.mainnet-beta.solana.com';
const PROGRAM_ID = new PublicKey(
  'zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW',
);

/** `PoolConfig`: version(1) bump(1) fixed(8) num(8) den(8) swapsPaused(1). */
const POOL_CONFIG_SIZE = 27;
const FIXED_FEE_OFFSET = 2;
const VARIABLE_NUMERATOR_OFFSET = 10;
const VARIABLE_DENOMINATOR_OFFSET = 18;

interface LiveFeeConfig {
  readonly fixed: bigint;
  readonly numerator: bigint;
  readonly denominator: bigint;
}

async function readLiveFeeConfig(
  mint: PublicKey,
): Promise<LiveFeeConfig | null> {
  const { Connection } = await import('@solana/web3.js');
  const conn = new Connection(RPC, 'confirmed');
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('pool_config'), mint.toBuffer()],
    PROGRAM_ID,
  );
  const info = await conn.getAccountInfo(pda, 'confirmed');
  if (!info) return null;
  expect(info.data.length).toBe(POOL_CONFIG_SIZE);
  return {
    fixed: info.data.readBigUInt64LE(FIXED_FEE_OFFSET),
    numerator: info.data.readBigUInt64LE(VARIABLE_NUMERATOR_OFFSET),
    denominator: info.data.readBigUInt64LE(VARIABLE_DENOMINATOR_OFFSET),
  };
}

describe('mirrored fee constants vs live mainnet PoolConfig', () => {
  it.each(CLOAK_SUPPORTED_MINTS.map((m) => [m.toBase58(), m] as const))(
    'matches the on-chain fee config for %s',
    async (_label, mint) => {
      const live = await readLiveFeeConfig(mint);
      // A pool with no PoolConfig has not been through the v3 migration; that
      // is a deployment fact worth surfacing, not a reason to pass silently.
      expect(live, 'pool has no v3 PoolConfig on chain').not.toBeNull();

      expect(live!.numerator).toBe(VARIABLE_FEE_NUMERATOR);
      expect(live!.denominator).toBe(VARIABLE_FEE_DENOMINATOR);
      expect(live!.fixed).toBe(fixedFeeFor(mint));

      // And the estimate the UI actually shows reproduces the chain's own
      // arithmetic, not just the constants feeding it.
      const amount = mint.equals(WSOL_MINT) ? 1_000_000_000n : 100_000_000n;
      const onChain =
        live!.fixed + (amount * live!.numerator) / live!.denominator;
      expect(estimateCloakFee(amount, mint)).toBe(onChain);
    },
  );

  it('pins the values this integration was built against', () => {
    // Guards the mirrors themselves, so a drift is attributed to the chain
    // rather than to someone quietly editing config.ts to make the test pass.
    expect(FIXED_FEE_LAMPORTS).toBe(5_000_000n);
    expect(DEFAULT_SPL_FIXED_FEE_RAW_UNITS).toBe(450_000n);
    expect(estimateCloakFee(100_000_000n, CLOAK_SUPPORTED_MINTS[1]!)).toBe(
      750_000n, // 0.45 + 0.3% of 100 USDC
    );
  });
});
