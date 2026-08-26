import { Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyLocalStackEnv,
  assertLocalStackReachable,
  connection,
  fundedKeypair,
  keypairSigner,
  lamports,
  memoryPendingStore,
} from './localStack.e2e';

applyLocalStackEnv();

const { WSOL_MINT, estimateCloakFee, MIN_DEPOSIT_LAMPORTS } =
  await import('./config');
const { runPrivateWithdraw } = await import('./privateWithdraw');
const { hasPendingCloakWithdraw } = await import('./pendingFlags');

/**
 * Flow A end-to-end: shield native SOL from a funded wallet into the pool,
 * then relay-submit a withdraw to a fresh recipient — the exact code path
 * `useCloakWithdraw.start()` runs, against a real program on a surfpool
 * mainnet fork with a real relay.
 */
describe('private withdraw (native SOL) against the local stack', () => {
  beforeAll(assertLocalStackReachable);

  it('shields and withdraws to the recipient, clearing the pending record', async () => {
    const depositor = await fundedKeypair(5);
    const signer = keypairSigner(depositor);
    const recipient = Keypair.generate().publicKey;
    const store = memoryPendingStore();

    const amountRaw = MIN_DEPOSIT_LAMPORTS * 3n; // 0.03 SOL, comfortably over the fee
    const before = await lamports(recipient);
    const stages: string[] = [];

    const result = await runPrivateWithdraw({
      signer,
      connection: connection(),
      mint: WSOL_MINT,
      amountRaw,
      recipient,
      store,
      onProgress: (stage) => {
        if (stages.at(-1) !== stage) stages.push(stage);
      },
    });

    expect(result.shieldSig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,}$/);
    expect(result.withdrawSig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,}$/);
    expect(stages).toEqual([
      'preflight',
      'deriving-keys',
      'shielding',
      'withdrawing',
      'done',
    ]);

    // The recipient is paid the amount minus the protocol fee. This is the
    // number the UI now promises as "Recipient receives", so it is asserted
    // rather than just checking the balance moved.
    const after = await lamports(recipient);
    const expected = amountRaw - estimateCloakFee(amountRaw, WSOL_MINT);
    expect(after - before).toBe(expected);

    // The pending record is a bearer secret; it must not survive a success.
    expect(
      await hasPendingCloakWithdraw(store, signer.publicKey.toBase58()),
    ).toBe(false);
    expect(store.dump().size).toBe(0);

    // The depositor paid the shield amount plus tx fees, nothing more.
    const depositorLeft = await lamports(depositor.publicKey);
    expect(depositorLeft).toBeLessThan(
      5n * BigInt(LAMPORTS_PER_SOL) - amountRaw,
    );
  });
});
