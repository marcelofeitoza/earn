import { PublicKey } from '@solana/web3.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CLOAK_SUPPORTED_MINTS,
  cloakConfigProblems,
  DEFAULT_SPL_FIXED_FEE_RAW_UNITS,
  estimateCloakFee,
  estimateCloakNetAmount,
  fixedFeeFor,
  FIXED_FEE_LAMPORTS,
  isCloakAmountAboveFee,
  isCloakEnabled,
  isCloakPrivateBalanceEnabled,
  isCloakSupportedMint,
  MIN_DEPOSIT_LAMPORTS,
  MIN_DEPOSIT_SPL_BASE_UNITS,
  minDepositFor,
  shouldUseChainRootForProof,
  WSOL_MINT,
} from './config';

const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const PROGRAM = 'zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW';

const CLOAK_ENV_KEYS = [
  'NEXT_PUBLIC_CLOAK_ENABLED',
  'NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED',
  'NEXT_PUBLIC_CLOAK_RELAY_URL',
  'NEXT_PUBLIC_CLOAK_PROGRAM_ID',
  'NEXT_PUBLIC_CLOAK_CIRCUITS_URL',
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(CLOAK_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const key of CLOAK_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of CLOAK_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('fee model (v3 / ceremony-2026-08-07)', () => {
  it('charges SOL a fixed component plus the variable rate', () => {
    const amount = 1_000_000_000n; // 1 SOL
    expect(estimateCloakFee(amount, WSOL_MINT)).toBe(
      FIXED_FEE_LAMPORTS + 3_000_000n,
    );
  });

  it('charges SPL a fixed component too — 0.45 tokens', () => {
    // v3 regression guard. An earlier revision charged SPL the variable rate
    // ONLY; `FeeConfig::calculate_total_fee` is fixed + variable for every
    // pool kind, and the SPL stable pools default to a 450_000 fixed fee.
    // Omitting it understated every USDC withdrawal by 0.45 USDC.
    const amount = 100_000_000n; // 100 USDC @ 6dp
    expect(estimateCloakFee(amount, USDC)).toBe(
      DEFAULT_SPL_FIXED_FEE_RAW_UNITS + 300_000n,
    );
    expect(estimateCloakFee(amount, USDC)).toBe(750_000n); // 0.75 USDC
  });

  it('reports what the recipient actually receives', () => {
    expect(estimateCloakNetAmount(100_000_000n, USDC)).toBe(99_250_000n);
    expect(estimateCloakNetAmount(1_000_000_000n, WSOL_MINT)).toBe(
      1_000_000_000n - FIXED_FEE_LAMPORTS - 3_000_000n,
    );
  });

  it('never reports a negative net amount', () => {
    expect(estimateCloakNetAmount(1n, WSOL_MINT)).toBe(0n);
    expect(estimateCloakNetAmount(1n, USDC)).toBe(0n);
  });

  it('rejects amounts the fee would swallow, on both pool kinds', () => {
    // Both minimums sit above their pool's total fee — the program asserts
    // this at compile time, so a minimum note is always withdrawable.
    expect(isCloakAmountAboveFee(MIN_DEPOSIT_LAMPORTS, WSOL_MINT)).toBe(true);
    expect(isCloakAmountAboveFee(MIN_DEPOSIT_SPL_BASE_UNITS, USDC)).toBe(true);

    expect(isCloakAmountAboveFee(FIXED_FEE_LAMPORTS, WSOL_MINT)).toBe(false);
    expect(isCloakAmountAboveFee(DEFAULT_SPL_FIXED_FEE_RAW_UNITS, USDC)).toBe(
      false,
    );
    // 0.5 USDC: below the 0.45 fixed fee + 0.3% — previously admitted.
    expect(isCloakAmountAboveFee(500_000n, USDC)).toBe(true);
    expect(isCloakAmountAboveFee(400_000n, USDC)).toBe(false);
  });

  it('exposes the per-mint fixed fee and minimum deposit', () => {
    expect(fixedFeeFor(WSOL_MINT)).toBe(FIXED_FEE_LAMPORTS);
    expect(fixedFeeFor(USDC)).toBe(DEFAULT_SPL_FIXED_FEE_RAW_UNITS);
    expect(minDepositFor(WSOL_MINT)).toBe(MIN_DEPOSIT_LAMPORTS);
    expect(minDepositFor(USDC)).toBe(MIN_DEPOSIT_SPL_BASE_UNITS);
  });

  it('keeps every minimum deposit above its own total fee', () => {
    // Mirrors the program's compile-time assert in constants.rs. If either a
    // minimum or a default fee is edited, this catches a dust-note footgun.
    for (const mint of [WSOL_MINT, USDC]) {
      const min = minDepositFor(mint);
      expect(min).toBeGreaterThan(estimateCloakFee(min, mint));
    }
  });

  it('rounds the variable fee down, never charging more than the rate', () => {
    const fixed = DEFAULT_SPL_FIXED_FEE_RAW_UNITS;
    expect(estimateCloakFee(1n, USDC)).toBe(fixed);
    expect(estimateCloakFee(333n, USDC)).toBe(fixed);
    expect(estimateCloakFee(334n, USDC)).toBe(fixed + 1n);
  });
});

describe('supported mints', () => {
  it('accepts the three live mainnet mints and nothing else', () => {
    for (const mint of CLOAK_SUPPORTED_MINTS) {
      expect(isCloakSupportedMint(mint)).toBe(true);
    }
    expect(
      isCloakSupportedMint(new PublicKey('11111111111111111111111111111111')),
    ).toBe(false);
  });
});

describe('config validation', () => {
  it('reports every missing piece rather than throwing later', () => {
    expect(cloakConfigProblems()).toContain('missing-relay-url');
    expect(cloakConfigProblems()).toContain('missing-program-id');
  });

  it('flags malformed values', () => {
    process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = 'not a url';
    process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = 'not-a-pubkey';
    process.env.NEXT_PUBLIC_CLOAK_CIRCUITS_URL = 'also not a url';
    const problems = cloakConfigProblems();
    expect(problems).toContain('invalid-relay-url');
    expect(problems).toContain('invalid-program-id');
    expect(problems).toContain('invalid-circuits-url');
  });

  it('treats an unset circuits URL as fine (the SDK has a default)', () => {
    process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = 'https://relay.cloak.ag';
    process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = PROGRAM;
    expect(cloakConfigProblems()).toEqual([]);
  });

  it('stays disabled when the flag is on but the env is incomplete', () => {
    // A half-configured deploy must not render Cloak UI that throws
    // "Invalid public key input" on every wallet-drawer open.
    process.env.NEXT_PUBLIC_CLOAK_ENABLED = 'true';
    expect(isCloakEnabled()).toBe(false);

    process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = 'https://relay.cloak.ag';
    expect(isCloakEnabled()).toBe(false);

    process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = PROGRAM;
    expect(isCloakEnabled()).toBe(true);
  });

  it('stays disabled when the flag is absent or not exactly "true"', () => {
    process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = 'https://relay.cloak.ag';
    process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = PROGRAM;
    expect(isCloakEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_CLOAK_ENABLED = '1';
    expect(isCloakEnabled()).toBe(false);
    process.env.NEXT_PUBLIC_CLOAK_ENABLED = 'TRUE';
    expect(isCloakEnabled()).toBe(false);
  });

  it('gates the private-balance section behind its own flag AND the main one', () => {
    process.env.NEXT_PUBLIC_CLOAK_RELAY_URL = 'https://relay.cloak.ag';
    process.env.NEXT_PUBLIC_CLOAK_PROGRAM_ID = PROGRAM;
    process.env.NEXT_PUBLIC_CLOAK_ENABLED = 'true';
    expect(isCloakPrivateBalanceEnabled()).toBe(false);

    process.env.NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED = 'true';
    expect(isCloakPrivateBalanceEnabled()).toBe(true);

    // Turning the parent flag off must take the child with it.
    process.env.NEXT_PUBLIC_CLOAK_ENABLED = 'false';
    expect(isCloakPrivateBalanceEnabled()).toBe(false);
  });
});

describe('shouldUseChainRootForProof', () => {
  it('only opts into the chain root for a loopback relay', () => {
    expect(shouldUseChainRootForProof('http://localhost:8080')).toBe(true);
    expect(shouldUseChainRootForProof('http://127.0.0.1:8080')).toBe(true);
    expect(shouldUseChainRootForProof('https://relay.cloak.ag')).toBe(false);
    expect(shouldUseChainRootForProof('')).toBe(false);
    expect(shouldUseChainRootForProof('garbage')).toBe(false);
  });
});
