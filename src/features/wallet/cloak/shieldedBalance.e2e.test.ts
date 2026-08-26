import { Keypair, PublicKey } from '@solana/web3.js';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyLocalStackEnv,
  assertLocalStackReachable,
  connection,
  fundedKeypair,
  keypairSigner,
  lamports,
  memoryNoteStore,
  waitForRelaySync,
} from './localStack.e2e';

applyLocalStackEnv();

const { setCircuitsPath } = await import('@cloak.dev/sdk');
const {
  WSOL_MINT,
  WSOL_MINT_ADDRESS,
  estimateCloakFee,
  getCloakConfig,
  MIN_DEPOSIT_LAMPORTS,
} = await import('./config');
const { deriveCloakKeys, winnerReceivingAddress } = await import('./keys');
const { deriveUtxoKeypairFromSpendKey, generateCloakKeys } =
  await import('@cloak.dev/sdk');
const { sponsorShieldToWinner } = await import('./sponsorShield');
const { scanForShieldedNotes } = await import('./shieldedScan');
const { computeShieldedBalance } = await import('./shieldedBalance');
const { listUnspentNotes, loadNoteStore } = await import('./noteStore');
const { unshieldFromStore, resolvePendingCloakUnshield } =
  await import('./unshieldFromStore');
const { encryptPendingRecord } = await import('./pendingCrypto');
const { hasPendingCloakUnshield, pendingUnshieldStoreKey } =
  await import('./pendingFlags');

// Only when actually configured. Passing '' clears the base the SDK build
// resolves on its own, and every proof then fails with "no circuits base is
// configured" - which is a broken harness, not a broken integration.
const circuitsUrl = getCloakConfig().circuitsUrl;
if (circuitsUrl) {
  setCircuitsPath(circuitsUrl);
}
const programId = new PublicKey(getCloakConfig().programId);

/**
 * Flows C, D and E, which only make sense in sequence: a sponsor pays a winner
 * into the shielded pool (C's ingress), the winner discovers it by scanning
 * (C), spends part of it to a public address (D), and settles a crash
 * checkpoint left behind by such a spend (E).
 *
 * This is also the only place `sponsorShieldToWinner` runs. It has no caller
 * in the app — that missing ingress is why the private-balance UI is behind
 * its own flag — so exercising it here is what proves the winner-side half
 * works at all once an ingress exists.
 */
async function newWinner() {
  const wallet = await fundedKeypair(2);
  const signer = keypairSigner(wallet);
  const keys = await deriveCloakKeys(signer.signMessage);
  return {
    signer,
    keys,
    walletAddress: signer.publicKey.toBase58(),
    store: memoryNoteStore(),
  };
}

async function sponsorPays(
  winnerKeys: Awaited<ReturnType<typeof deriveCloakKeys>>,
  amountRaw: bigint,
) {
  const sponsor = await fundedKeypair(5);
  // v3 delivery is a two-step (deposit-to-self, then shield-to-shield send),
  // so the sponsor needs its own Cloak identity to own the intermediate note.
  const sponsorCloak = generateCloakKeys(new Uint8Array(64).fill(11));
  const sponsorUtxoKeypair = await deriveUtxoKeypairFromSpendKey(
    sponsorCloak.spend.sk_spend,
  );
  const result = await sponsorShieldToWinner({
    connection: connection(),
    programId,
    relayUrl: getCloakConfig().relayUrl,
    sponsorKeypair: sponsor,
    sponsorUtxoKeypair,
    winnerAddress: winnerReceivingAddress(winnerKeys),
    mint: WSOL_MINT,
    amountRaw,
  });
  await waitForRelaySync(WSOL_MINT_ADDRESS);
  return result;
}

async function scan(w: Awaited<ReturnType<typeof newWinner>>) {
  return scanForShieldedNotes({
    connection: connection(),
    programId,
    mints: [WSOL_MINT],
    keys: w.keys,
    walletAddress: w.walletAddress,
    store: w.store,
  });
}

describe('flow C — winner discovers a sponsor payment by scanning', () => {
  beforeAll(assertLocalStackReachable);

  it('finds the note, values it correctly, and is idempotent', async () => {
    const w = await newWinner();
    const amountRaw = MIN_DEPOSIT_LAMPORTS * 5n;

    const sponsored = await sponsorPays(w.keys, amountRaw);
    // Two transactions in v3: the sponsor's deposit, then the send that
    // actually publishes the winner's delivery carrier.
    expect(sponsored.depositSignature).not.toBe(sponsored.deliverySignature);

    const first = await scan(w);
    expect(first.newNotesFound).toBe(1);
    // Every accepted note must have had its declared commitment recomputed.
    expect(first.unverifiedCarriers).toBe(0);

    const state = await loadNoteStore(
      w.store,
      w.walletAddress,
      w.keys.masterSeed,
    );
    expect(computeShieldedBalance(state, WSOL_MINT_ADDRESS)).toBe(amountRaw);
    const notes = listUnspentNotes(state, WSOL_MINT_ADDRESS);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.source).toBe('sponsor');
    // Leaf index resolved from the relay's synced commitment set.
    expect(notes[0]!.leafIndex).not.toBeNull();

    // Re-scanning must not double-count the same note.
    const second = await scan(w);
    expect(second.newNotesFound).toBe(0);
    const after = await loadNoteStore(
      w.store,
      w.walletAddress,
      w.keys.masterSeed,
    );
    expect(computeShieldedBalance(after, WSOL_MINT_ADDRESS)).toBe(amountRaw);
  });

  it('does not decrypt a note addressed to a different winner', async () => {
    const alice = await newWinner();
    const bob = await newWinner();
    await sponsorPays(alice.keys, MIN_DEPOSIT_LAMPORTS * 2n);

    const bobScan = await scan(bob);
    expect(bobScan.newNotesFound).toBe(0);
    const bobState = await loadNoteStore(
      bob.store,
      bob.walletAddress,
      bob.keys.masterSeed,
    );
    expect(computeShieldedBalance(bobState, WSOL_MINT_ADDRESS)).toBe(0n);
  });
});

describe('flow D — winner unshields to a public wallet', () => {
  beforeAll(assertLocalStackReachable);

  it('pays the recipient net of fee, spends the input, and keeps the change', async () => {
    const w = await newWinner();
    const funded = MIN_DEPOSIT_LAMPORTS * 8n;
    await sponsorPays(w.keys, funded);
    await scan(w);

    const recipient = Keypair.generate().publicKey;
    const before = await lamports(recipient);
    const withdrawAmount = MIN_DEPOSIT_LAMPORTS * 3n;

    const result = await unshieldFromStore({
      connection: connection(),
      keys: w.keys,
      walletAddress: w.walletAddress,
      store: w.store,
      mint: WSOL_MINT,
      withdrawAmount,
      recipient,
    });

    const after = await lamports(recipient);
    expect(after - before).toBe(
      withdrawAmount - estimateCloakFee(withdrawAmount, WSOL_MINT),
    );

    expect(result.spentCommitments).toHaveLength(1);
    expect(result.changeAmount).toBe(funded - withdrawAmount);

    const state = await loadNoteStore(
      w.store,
      w.walletAddress,
      w.keys.masterSeed,
    );
    // Input consumed, change tracked, balance conserved.
    expect(computeShieldedBalance(state, WSOL_MINT_ADDRESS)).toBe(
      funded - withdrawAmount,
    );
    const unspent = listUnspentNotes(state, WSOL_MINT_ADDRESS);
    expect(unspent).toHaveLength(1);
    expect(unspent[0]!.source).toBe('change');

    // The checkpoint is cleared only after the bookkeeping lands.
    expect(await hasPendingCloakUnshield(w.store, w.walletAddress)).toBe(false);
  });

  it('refuses an amount the fee would swallow, before any proving', async () => {
    const w = await newWinner();
    await sponsorPays(w.keys, MIN_DEPOSIT_LAMPORTS * 3n);
    await scan(w);

    await expect(
      unshieldFromStore({
        connection: connection(),
        keys: w.keys,
        walletAddress: w.walletAddress,
        store: w.store,
        mint: WSOL_MINT,
        withdrawAmount: 1_000n, // far below the 0.005 SOL fixed fee
        recipient: Keypair.generate().publicKey,
      }),
    ).rejects.toThrow(/recipient would receive nothing/);
  });

  it('refuses to spend more than the shielded balance', async () => {
    const w = await newWinner();
    await sponsorPays(w.keys, MIN_DEPOSIT_LAMPORTS * 2n);
    await scan(w);

    await expect(
      unshieldFromStore({
        connection: connection(),
        keys: w.keys,
        walletAddress: w.walletAddress,
        store: w.store,
        mint: WSOL_MINT,
        withdrawAmount: MIN_DEPOSIT_LAMPORTS * 50n,
        recipient: Keypair.generate().publicKey,
      }),
    ).rejects.toThrow(/cannot cover withdraw amount/);
  });
});

describe('flow E — settling a crashed unshield checkpoint', () => {
  beforeAll(assertLocalStackReachable);

  async function writeCheckpoint(
    w: Awaited<ReturnType<typeof newWinner>>,
    commitments: readonly string[],
  ) {
    await w.store.set(
      pendingUnshieldStoreKey(w.walletAddress),
      await encryptPendingRecord(
        w.keys.masterSeed,
        JSON.stringify({
          stage: 'spending',
          walletAddress: w.walletAddress,
          mint: WSOL_MINT_ADDRESS,
          withdrawAmount: MIN_DEPOSIT_LAMPORTS.toString(),
          recipient: Keypair.generate().publicKey.toBase58(),
          spentCommitments: commitments,
        }),
      ),
    );
  }

  it('reports not-submitted when the spend never landed, and clears it', async () => {
    const w = await newWinner();
    await sponsorPays(w.keys, MIN_DEPOSIT_LAMPORTS * 4n);
    await scan(w);
    const state = await loadNoteStore(
      w.store,
      w.walletAddress,
      w.keys.masterSeed,
    );
    const note = listUnspentNotes(state, WSOL_MINT_ADDRESS)[0]!;

    // Checkpoint written, but the spend was never broadcast.
    await writeCheckpoint(w, [note.commitment]);
    expect(await hasPendingCloakUnshield(w.store, w.walletAddress)).toBe(true);

    const resolution = await resolvePendingCloakUnshield({
      connection: connection(),
      keys: w.keys,
      walletAddress: w.walletAddress,
      store: w.store,
    });

    expect(resolution?.outcome).toBe('not-submitted');
    expect(await hasPendingCloakUnshield(w.store, w.walletAddress)).toBe(false);
    // Funds untouched and still spendable.
    const after = await loadNoteStore(
      w.store,
      w.walletAddress,
      w.keys.masterSeed,
    );
    expect(computeShieldedBalance(after, WSOL_MINT_ADDRESS)).toBe(
      MIN_DEPOSIT_LAMPORTS * 4n,
    );
  });

  it('reports settled when the spend did land, and clears it', async () => {
    const w = await newWinner();
    const funded = MIN_DEPOSIT_LAMPORTS * 6n;
    await sponsorPays(w.keys, funded);
    await scan(w);

    const spend = await unshieldFromStore({
      connection: connection(),
      keys: w.keys,
      walletAddress: w.walletAddress,
      store: w.store,
      mint: WSOL_MINT,
      withdrawAmount: MIN_DEPOSIT_LAMPORTS * 2n,
      recipient: Keypair.generate().publicKey,
    });
    await waitForRelaySync(WSOL_MINT_ADDRESS);

    // Re-arm the checkpoint: models a crash after the spend confirmed but
    // before the local bookkeeping finished.
    await writeCheckpoint(w, spend.spentCommitments);

    const resolution = await resolvePendingCloakUnshield({
      connection: connection(),
      keys: w.keys,
      walletAddress: w.walletAddress,
      store: w.store,
    });

    expect(resolution?.outcome).toBe('settled');
    expect(await hasPendingCloakUnshield(w.store, w.walletAddress)).toBe(false);
  });

  it('returns null when there is no checkpoint at all', async () => {
    const w = await newWinner();
    await expect(
      resolvePendingCloakUnshield({
        connection: connection(),
        keys: w.keys,
        walletAddress: w.walletAddress,
        store: w.store,
      }),
    ).resolves.toBeNull();
  });

  it('blocks a new unshield while a checkpoint is unresolved', async () => {
    const w = await newWinner();
    await sponsorPays(w.keys, MIN_DEPOSIT_LAMPORTS * 4n);
    await scan(w);
    await writeCheckpoint(w, ['ab'.repeat(32)]);

    await expect(
      unshieldFromStore({
        connection: connection(),
        keys: w.keys,
        walletAddress: w.walletAddress,
        store: w.store,
        mint: WSOL_MINT,
        withdrawAmount: MIN_DEPOSIT_LAMPORTS,
        recipient: Keypair.generate().publicKey,
      }),
    ).rejects.toThrow(/has not been reconciled yet/);
  });
});
