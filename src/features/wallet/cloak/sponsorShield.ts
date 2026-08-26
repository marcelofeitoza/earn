import {
  createRecoverableDepositUtxo,
  createUtxo,
  createZeroUtxo,
  getNkFromUtxoPrivateKey,
  randomDepositNoteSalt,
  setCircuitsPath,
  transact,
  type MerkleTree,
  type TransactResult,
  type Utxo,
  type UtxoKeypair,
} from '@cloak.dev/sdk';
import { type Connection, type Keypair, type PublicKey } from '@solana/web3.js';

import { getCloakConfig, shouldUseChainRootForProof } from './config';
import { hexToBytes } from './hex';
import { type CloakReceivingAddress } from './keys';
import { assertCloakSdkConstants } from './sdkConstants';

/**
 * Sponsor-side delivery of a shielded payment to a winner: the sponsor (Earn,
 * paying out a bounty) moves funds into the winner's shielded balance without
 * ever holding spend authority over the resulting note.
 *
 * ⚠️ REWRITTEN FOR v3 (ceremony-2026-08-07), AND IT IS NOW TWO TRANSACTIONS.
 *
 * The previous implementation did this in ONE deposit: it built a
 * winner-owned output and attached a 112-byte envelope via
 * `TransactOptions.encryptedNotes`. v3 forbids that. The relay accepts a
 * recipient-delivery envelope on a SHIELD-TO-SHIELD SEND ONLY
 * (`public_amount == 0`) and rejects the field outright on a deposit - so the
 * old single-transaction ingress would have produced a winner-owned note with
 * NO discovery carrier: valid, spendable, and permanently invisible to its
 * owner. Funds would look delivered and be unreachable.
 *
 * The v3 shape is therefore:
 *
 *   1. DEPOSIT into a note the SPONSOR owns, anchored to the sponsor's own
 *      `nk` so it is recoverable if step 2 never runs.
 *   2. SEND that note shield-to-shield to the winner, with
 *      `recipientViewingPublicKey` set, which is what makes the relay publish
 *      the CLKD1 carrier the winner's scan can find.
 *
 * ⚠️ CONSEQUENCES A CALLER MUST DECIDE ON - this is why it still has no caller:
 *   - Two transactions, two fee events, and a window between them where the
 *     sponsor transiently holds the winner's funds in its own shielded
 *     balance. A crash between 1 and 2 leaves them there, recoverable by the
 *     sponsor's `nk` but NOT delivered.
 *   - The sponsor needs its own Cloak identity (an `nk`), which is new custody
 *     surface Earn does not have today.
 *
 * See `CLOAK_MERGE_CHECKLIST.md` § "Blocked on a separate change".
 */

const circuitsUrl = getCloakConfig().circuitsUrl;
if (circuitsUrl) {
  setCircuitsPath(circuitsUrl);
}

export interface SponsorShieldParams {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly relayUrl: string;
  /** Node-side depositor. Also the transient owner between step 1 and step 2. */
  readonly sponsorKeypair: Keypair;
  /** The sponsor's own Cloak UTXO keypair - owns the intermediate note. */
  readonly sponsorUtxoKeypair: UtxoKeypair;
  /** PUBLIC-ONLY - never inspected for private material. */
  readonly winnerAddress: CloakReceivingAddress;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly onProgress?: (status: string) => void;
}

export interface SponsorShieldResult {
  /** Step 1: the sponsor's own deposit. */
  readonly depositSignature: string;
  /** Step 2: the shield-to-shield send that actually delivers to the winner. */
  readonly deliverySignature: string;
  /**
   * Salt anchoring the intermediate sponsor-owned note. Persist it until
   * `deliverySignature` is confirmed: if step 2 fails, this is what lets the
   * sponsor recover the funds rather than stranding them.
   */
  readonly intermediateNoteSalt: bigint;
  readonly merkleTree: MerkleTree | undefined;
}

export async function sponsorShieldToWinner(
  params: SponsorShieldParams,
): Promise<SponsorShieldResult> {
  const {
    connection,
    programId,
    relayUrl,
    sponsorKeypair,
    sponsorUtxoKeypair,
    winnerAddress,
    mint,
    amountRaw,
    onProgress,
  } = params;

  assertCloakSdkConstants();

  const baseOptions = {
    connection,
    programId,
    relayUrl,
    depositorKeypair: sponsorKeypair,
    walletPublicKey: sponsorKeypair.publicKey,
    // Let the SDK register the sponsor's viewing key before intake. v3 requires
    // it: the relay answers "Authenticated sender has no registered viewing
    // key" otherwise. `enforceViewingKeyRegistration: false` used to sit here
    // and does NOT exempt the caller - it only stops the SDK registering.
    // `depositorKeypair` above is what the registration signs with.
    useChainRootForProof: shouldUseChainRootForProof(relayUrl),
    onProgress,
  };

  // ---- Step 1: deposit into a sponsor-owned, sponsor-recoverable note ----
  onProgress?.('depositing');
  const sponsorNk = getNkFromUtxoPrivateKey(sponsorUtxoKeypair.privateKey);
  const { utxo: intermediate, noteSalt } = await createRecoverableDepositUtxo(
    amountRaw,
    sponsorNk,
    mint,
    randomDepositNoteSalt(),
  );

  const deposit: TransactResult = await transact(
    {
      inputUtxos: [await createZeroUtxo(mint)],
      outputUtxos: [intermediate],
      externalAmount: amountRaw,
      depositor: sponsorKeypair.publicKey,
    },
    {
      ...baseOptions,
      chainNoteViewingKeyNk: sponsorNk,
      chainNoteSalt: noteSalt,
    },
  );

  const deposited = deposit.outputUtxos[0];
  if (!deposited) {
    throw new Error('Sponsor deposit returned no output UTXO.');
  }

  // ---- Step 2: shield-to-shield send, carrying the winner's envelope ----
  onProgress?.('delivering');
  const winnerOutput: Utxo = await createUtxo(
    amountRaw,
    // The sponsor never learns the winner's UTXO private key - only the public
    // field element the commitment binds to.
    { privateKey: 0n, publicKey: BigInt(winnerAddress.utxo_pubkey) },
    mint,
  );

  const delivery: TransactResult = await transact(
    {
      inputUtxos: [deposited],
      outputUtxos: [winnerOutput],
      // A send releases nothing publicly. This is precisely the condition the
      // relay requires before it will publish a delivery carrier.
      externalAmount: 0n,
    },
    {
      ...baseOptions,
      cachedMerkleTree: deposit.merkleTree,
      recipientViewingPublicKey: hexToBytes(winnerAddress.viewing_pubkey_hex),
    },
  );

  return {
    depositSignature: deposit.signature,
    deliverySignature: delivery.signature,
    intermediateNoteSalt: noteSalt,
    merkleTree: delivery.merkleTree,
  };
}
