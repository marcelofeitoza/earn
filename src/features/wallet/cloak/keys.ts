import {
  bytesToHex,
  type CloakKeyPair,
  deriveUtxoKeypairFromSpendKey,
  deriveViewingKeyFromNk,
  generateCloakKeys,
  getNkFromUtxoPrivateKey,
  SIGN_IN_MESSAGE,
  type UtxoKeypair,
} from '@cloak.dev/sdk';

/**
 * Deterministic key derivation, framework-free (takes a plain signMessage
 * function so it works from a wallet-adapter-shaped signer, a raw Privy
 * hook result, or a Node driver's in-memory Keypair alike). Pattern mirrors
 * `web/hooks/use-cloak-sdk.ts:486-500`: the same signature over the same
 * message always yields the same keys, so a stranded shielded note is
 * always recoverable by re-signing - no key material is ever persisted.
 */

export interface CloakKeys {
  readonly cloakKeyPair: CloakKeyPair;
  readonly utxoKeypair: UtxoKeypair;
  /**
   * The raw `SIGN_IN_MESSAGE` signature this call derived everything else
   * from. Exposed (not just consumed internally) so `privateWithdraw.ts` can
   * feed the SAME signature into `pendingCrypto.ts`'s HKDF as the pending
   * -record encryption key without a second `signMessage` call - deriving
   * keys already happens on both the run and resume paths, so reusing this
   * value keeps decryption prompt-free.
   */
  readonly masterSeed: Uint8Array;
}

export async function deriveCloakKeys(
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<CloakKeys> {
  const encodedMessage = new TextEncoder().encode(SIGN_IN_MESSAGE);
  const signature = await signMessage(encodedMessage);
  const masterSeed = new Uint8Array(signature);

  const cloakKeyPair = generateCloakKeys(masterSeed);
  const utxoKeypair = await deriveUtxoKeypairFromSpendKey(
    cloakKeyPair.spend.sk_spend,
  );

  return { cloakKeyPair, utxoKeypair, masterSeed };
}

/**
 * A Cloak identity's shareable "receiving address" - public-only, no spend
 * authority. `pvk_hex` is the X25519 public view key a sponsor encrypts a
 * recipient-directed note's compact blob to (`sponsorShield.ts`); `utxo_pubkey`
 * (decimal bigint string) is the Poseidon field element the sponsor's output
 * UTXO commitment binds to. Sharing this pair lets someone else deposit
 * directly into this identity's shielded balance without ever seeing (or
 * needing) `masterSeed`/`sk_spend`/`utxoKeypair.privateKey`.
 *
 * Mirrors `shielded-payout-spike/spike.ts`'s `deriveWinnerPublicIdentityAsync`,
 * but sync and reusing `CloakKeys` already derived by `deriveCloakKeys`
 * instead of re-deriving from raw seed bytes.
 *
 * ⚠️ TODO(cloak-ingress): unused today. This is the winner half of the
 * missing sponsor ingress - the value a winner would publish so a payout job
 * could call `sponsorShield.ts`'s `sponsorShieldToWinner` against it. Kept
 * (rather than deleted as an unused export) because it is half of a designed,
 * tested pair; see `sponsorShield.ts`'s TODO and `CLOAK_MERGE_CHECKLIST.md`
 * § "Blocked on a separate change".
 */
export interface CloakReceivingAddress {
  /**
   * The recipient's 32-byte X25519 PUBLIC viewing key, hex.
   *
   * ⚠️ CHANGED FOR v3 (ceremony-2026-08-07). This used to be
   * `cloakKeyPair.view.pvk_hex`. v3 discovery is keyed on `nk` - the incoming
   * viewing base - so a delivery envelope must be sealed to
   * `deriveViewingKeyFromNk(nk).publicKey` instead. Sealing to the old key
   * produces a carrier the recipient's own scan cannot open.
   */
  readonly viewing_pubkey_hex: string;
  /** Poseidon field element the sponsor's output UTXO commitment binds to. */
  readonly utxo_pubkey: string;
}

/**
 * A Cloak identity's shareable "receiving address" - public-only, no spend
 * authority. Sharing this pair lets someone else deliver a shielded note to
 * this identity without ever seeing `masterSeed` / `sk_spend` /
 * `utxoKeypair.privateKey`.
 *
 * ⚠️ TODO(cloak-ingress): unused today. This is the winner half of the missing
 * sponsor ingress - see `sponsorShield.ts` and `CLOAK_MERGE_CHECKLIST.md`
 * § "Blocked on a separate change".
 */
export function winnerReceivingAddress(keys: CloakKeys): CloakReceivingAddress {
  const nk = getNkFromUtxoPrivateKey(keys.utxoKeypair.privateKey);
  return {
    viewing_pubkey_hex: bytesToHex(deriveViewingKeyFromNk(nk).publicKey),
    utxo_pubkey: keys.utxoKeypair.publicKey.toString(),
  };
}
