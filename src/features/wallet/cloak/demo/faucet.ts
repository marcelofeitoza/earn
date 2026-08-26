import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from '@solana/web3.js';
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';

/**
 * USDC faucet for the demo, funded at validator genesis.
 *
 * The demo wallet is generated in the browser, so its USDC balance cannot be
 * seeded at genesis the way a fixed account can. Instead a deterministic
 * throwaway keypair holds a large USDC balance on the local ledger and this
 * transfers from it on demand.
 *
 * ⚠️ The secret below is deliberately public and worthless: it is derived from
 * a fixed ASCII seed and only ever holds balances on a local `--reset`
 * validator. It exists so the demo needs no out-of-band setup. It must never be
 * funded on a real network.
 */
const FAUCET_SEED = 'cloak-demo-usdc-faucet-v1';
const USDC_MINT = new PublicKey(
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
);

export function demoFaucetKeypair(): Keypair {
  const seed = new Uint8Array(32);
  new TextEncoder().encodeInto(FAUCET_SEED, seed);
  return Keypair.fromSeed(seed);
}

export interface FaucetResult {
  readonly signature: string;
  readonly amountRaw: bigint;
}

/**
 * Sends `amountRaw` USDC to `recipient`, creating their token account if
 * needed. The faucet pays, so the demo wallet needs no SOL for this step.
 */
export async function fundDemoWalletWithUsdc(
  connection: Connection,
  recipient: PublicKey,
  amountRaw = 500_000_000n, // 500 USDC
): Promise<FaucetResult> {
  const faucet = demoFaucetKeypair();
  const from = getAssociatedTokenAddressSync(USDC_MINT, faucet.publicKey, true);
  const to = getAssociatedTokenAddressSync(USDC_MINT, recipient, true);

  const tx = new Transaction();
  const exists = await getAccount(connection, to).catch(() => null);
  if (!exists) {
    tx.add(
      createAssociatedTokenAccountInstruction(
        faucet.publicKey,
        to,
        recipient,
        USDC_MINT,
      ),
    );
  }
  tx.add(
    createTransferInstruction(from, to, faucet.publicKey, amountRaw),
  );

  tx.feePayer = faucet.publicKey;
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.sign(faucet);

  const signature = await connection.sendRawTransaction(tx.serialize());
  await confirmBySignatureStatus(connection, signature);
  return { signature, amountRaw };
}

/**
 * Waits on the signature's own status rather than `confirmTransaction`.
 *
 * The blockhash-expiry form races here: the local validator produces blocks far
 * faster than mainnet and every RPC call goes through the demo's same-origin
 * proxy, so `lastValidBlockHeight` can pass while the transaction is already
 * confirmed — reporting a failure for a transfer that landed. Polling the
 * status answers the question actually being asked.
 */
async function confirmBySignatureStatus(
  connection: Connection,
  signature: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { value } = await connection.getSignatureStatus(signature, {
      searchTransactionHistory: true,
    });
    if (value?.err) {
      throw new Error(`Transaction ${signature} failed: ${JSON.stringify(value.err)}`);
    }
    if (
      value?.confirmationStatus === 'confirmed' ||
      value?.confirmationStatus === 'finalized'
    ) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${signature} to confirm`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
