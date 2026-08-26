import { Keypair } from '@solana/web3.js';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  applyLocalStackEnv,
  assertLocalStackReachable,
  connection,
  fundedKeypair,
  keypairSigner,
  lamports,
  memoryPendingStore,
  RELAY_URL,
  waitForRelaySync,
} from './localStack.e2e';

applyLocalStackEnv();

const { createUtxo, createZeroUtxo, serializeUtxo, transact, setCircuitsPath } =
  await import('@cloak.dev/sdk');
const {
  WSOL_MINT,
  WSOL_MINT_ADDRESS,
  estimateCloakFee,
  MIN_DEPOSIT_LAMPORTS,
  getCloakConfig,
} = await import('./config');
const { deriveCloakKeys } = await import('./keys');
const { resumePrivateWithdraw } = await import('./privateWithdraw');
const { encryptPendingRecord } = await import('./pendingCrypto');
const { pendingWithdrawStoreKey, hasPendingCloakWithdraw } =
  await import('./pendingFlags');
const { bytesToHex } = await import('./hex');

// Only when actually configured. Passing '' clears the base the SDK build
// resolves on its own, and every proof then fails with "no circuits base is
// configured" - which is a broken harness, not a broken integration.
const circuitsUrl = getCloakConfig().circuitsUrl;
if (circuitsUrl) {
  setCircuitsPath(circuitsUrl);
}

/**
 * Flow B: crash between the shield confirming and the withdraw being
 * submitted, then resume.
 *
 * The crash is simulated by doing the shield leg with the same SDK calls
 * `runPrivateWithdraw` makes, then writing exactly the record it would have
 * written (same key, same AES-GCM envelope) — and never calling the withdraw.
 * That is the on-disk state a killed tab actually leaves behind, so
 * `resumePrivateWithdraw` is exercised against real crash residue rather than
 * a hand-waved fixture.
 */
async function shieldWithoutWithdrawing(amountRaw: bigint) {
  const depositor = await fundedKeypair(5);
  const signer = keypairSigner(depositor);
  const keys = await deriveCloakKeys(signer.signMessage);
  const config = getCloakConfig();

  const zeroInput = await createZeroUtxo(WSOL_MINT);
  const outputUtxo = await createUtxo(amountRaw, keys.utxoKeypair, WSOL_MINT);
  const shield = await transact(
    {
      inputUtxos: [zeroInput],
      outputUtxos: [outputUtxo],
      externalAmount: amountRaw,
      depositor: signer.publicKey,
    },
    {
      connection: connection(),
      programId: new (await import('@solana/web3.js')).PublicKey(
        config.programId,
      ),
      relayUrl: config.relayUrl,
      depositorKeypair: depositor,
      walletPublicKey: signer.publicKey,
      enforceViewingKeyRegistration: false,
      useChainRootForProof: true,
    },
  );

  const shieldedUtxo = shield.outputUtxos[0]!;
  const recipient = Keypair.generate().publicKey;
  const store = memoryPendingStore();
  await store.set(
    pendingWithdrawStoreKey(signer.publicKey.toBase58()),
    await encryptPendingRecord(
      keys.masterSeed,
      JSON.stringify({
        stage: 'shielded',
        walletAddress: signer.publicKey.toBase58(),
        mint: WSOL_MINT.toBase58(),
        amountRaw: amountRaw.toString(),
        recipient: recipient.toBase58(),
        shieldSig: shield.signature,
        outputUtxo: bytesToHex(serializeUtxo(shieldedUtxo)),
      }),
    ),
  );
  await waitForRelaySync(WSOL_MINT_ADDRESS);
  return { signer, store, recipient, amountRaw, shieldSig: shield.signature };
}

describe('resume a crashed private withdraw', () => {
  beforeAll(assertLocalStackReachable);

  it('completes the withdraw from the persisted record alone', async () => {
    const amountRaw = MIN_DEPOSIT_LAMPORTS * 3n;
    const { signer, store, recipient, shieldSig } =
      await shieldWithoutWithdrawing(amountRaw);

    const before = await lamports(recipient);
    const result = await resumePrivateWithdraw({
      signer,
      connection: connection(),
      store,
    });

    expect(result).not.toBeNull();
    expect(result!.shieldSig).toBe(shieldSig);
    expect(result!.withdrawSig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,}$/);

    const after = await lamports(recipient);
    expect(after - before).toBe(
      amountRaw - estimateCloakFee(amountRaw, WSOL_MINT),
    );

    // Cleared only after the withdraw confirmed.
    expect(
      await hasPendingCloakWithdraw(store, signer.publicKey.toBase58()),
    ).toBe(false);
  });

  it('refuses to resume a record whose UTXO belongs to different Cloak keys', async () => {
    // Decryptable (written under THIS wallet's seed) but carrying another
    // wallet's note. This is the shape a copied/corrupted storage entry has,
    // and the guard exists so a resume never tries to spend someone else's
    // note with the wrong spend key.
    const victim = keypairSigner(await fundedKeypair(1));
    const victimKeys = await deriveCloakKeys(victim.signMessage);
    const other = keypairSigner(await fundedKeypair(1));
    const otherKeys = await deriveCloakKeys(other.signMessage);

    const foreignUtxo = await createUtxo(
      MIN_DEPOSIT_LAMPORTS,
      otherKeys.utxoKeypair,
      WSOL_MINT,
    );
    const store = memoryPendingStore();
    await store.set(
      pendingWithdrawStoreKey(victim.publicKey.toBase58()),
      await encryptPendingRecord(
        victimKeys.masterSeed,
        JSON.stringify({
          stage: 'shielded',
          walletAddress: victim.publicKey.toBase58(),
          mint: WSOL_MINT.toBase58(),
          amountRaw: MIN_DEPOSIT_LAMPORTS.toString(),
          recipient: Keypair.generate().publicKey.toBase58(),
          shieldSig: 'x'.repeat(64),
          outputUtxo: bytesToHex(serializeUtxo(foreignUtxo)),
        }),
      ),
    );

    await expect(
      resumePrivateWithdraw({
        signer: victim,
        connection: connection(),
        store,
      }),
    ).rejects.toThrow(/does not belong to the re-derived Cloak keys/);
  });

  it('reports an already-spent note instead of silently succeeding, and keeps the record', async () => {
    const amountRaw = MIN_DEPOSIT_LAMPORTS * 2n;
    const { signer, store } = await shieldWithoutWithdrawing(amountRaw);
    const key = pendingWithdrawStoreKey(signer.publicKey.toBase58());
    const record = (await store.get(key))!;

    await resumePrivateWithdraw({ signer, connection: connection(), store });
    expect(await store.get(key)).toBeNull();

    // Re-arm the same record: models "withdraw confirmed, but the clear never
    // ran". The note's nullifier is now on chain.
    await store.set(key, record);
    await waitForRelaySync(WSOL_MINT_ADDRESS);

    await expect(
      resumePrivateWithdraw({ signer, connection: connection(), store }),
    ).rejects.toThrow(/already spent before this resume attempt/);

    // Deliberately NOT cleared — clearing here would mask a stolen note.
    expect(await store.get(key)).not.toBeNull();
  });

  it('returns null when nothing is pending, without prompting a signature', async () => {
    const signer = keypairSigner(await fundedKeypair(1));
    let signatureRequests = 0;
    const counting = {
      ...signer,
      signMessage: async (m: Uint8Array) => {
        signatureRequests += 1;
        return signer.signMessage(m);
      },
    };
    const result = await resumePrivateWithdraw({
      signer: counting,
      connection: connection(),
      store: memoryPendingStore(),
    });
    expect(result).toBeNull();
    // The existence check must not decrypt, so it must not sign.
    expect(signatureRequests).toBe(0);
    expect(RELAY_URL).toContain('http');
  });
});
