import {
  buildMerkleTreeFromRelay,
  bytesToHex,
  computeUtxoCommitment,
  createUtxo,
  createZeroUtxo,
  deserializeUtxo,
  fullWithdraw,
  hexToBytes,
  type MerkleTree,
  MIN_DEPOSIT_LAMPORTS,
  serializeUtxo,
  setCircuitsPath,
  transact,
  type TransactOptions,
  type TransactResult,
  type Utxo,
  UtxoAlreadySpentError,
} from '@cloak.dev/sdk';
import { type Connection, PublicKey } from '@solana/web3.js';

import {
  GAS_HEADROOM_LAMPORTS,
  WSOL_MINT,
  getCloakConfig,
  isCloakSupportedMint,
  shouldUseChainRootForProof,
} from './config';
import { deriveCloakKeys } from './keys';
import { decryptPendingRecord, encryptPendingRecord } from './pendingCrypto';
import { type CloakSigner } from './privySigner';

/**
 * Framework-free orchestrator: shield from the connected wallet into Cloak's
 * pool, then immediately relay-submit a withdraw to the recipient (D1 -
 * one-shot flow, no persistent shielded-balance tab). No React, no
 * `window`/`localStorage`/posthog - a Node driver can import this file
 * directly and exercise the same code path the app runs.
 *
 * Module-instance gotcha (cloak-pay/payments-sdk/src/index.ts:121-130):
 * `setCircuitsPath` must be called on THIS module's own `@cloak.dev/sdk`
 * import, at module load, not lazily inside a function - a different
 * resolved copy of the package (nested vs hoisted node_modules) would stay
 * pointed at the SDK's default circuits and silently desync from the
 * deployed vkey (on-chain ProofInvalid / 0x1010). When
 * NEXT_PUBLIC_CLOAK_CIRCUITS_URL is unset, the SDK's own default (GCS
 * 0.1.0, matching the pre-v3/main-branch program lineage) is left as-is.
 */
const circuitsUrl = getCloakConfig().circuitsUrl;
if (circuitsUrl) {
  setCircuitsPath(circuitsUrl);
}

/**
 * `@cloak.dev/sdk`'s deposit/shield path
 * (`submitTransactionDirect` -> `Buffer.from(publicAmountBytes).readBigInt64LE(0)`)
 * assumes a Node-complete `Buffer` global (bare identifier, no import - the
 * SDK's dist bundle never imports the `buffer` npm package, so bundler
 * `resolveAlias`/module-alias tricks can't intercept it). In a Next.js
 * client bundle, Turbopack transparently injects its own minimal ambient
 * `Buffer` for that bare identifier - `Buffer.from(...)` succeeds, but the
 * result's prototype is missing the newer BigInt read/write methods, so the
 * very next call throws `readBigInt64LE is not a function`. Found via
 * in-browser verification (2026-08-07): the shield step crashed with this
 * exact error on the fresh local stack, confirmed by reading the relay log
 * (nothing reached `/transact` - the crash was 100% client-side, before any
 * network call, despite the SDK's own error wrapper mislabeling it "Relay
 * returned an error"). Whatever `Buffer` implementation Turbopack injects is
 * `Uint8Array`-based (confirmed: `Buffer.from` returns a real, usable
 * `Uint8Array`) - patching the four BigInt accessors onto `Uint8Array`'s own
 * prototype fixes every `Buffer`-shaped object app-wide, independent of
 * which specific polyfill instance created it. No-op if a complete
 * implementation is already present (real Node, or a future Next.js fix).
 *
 * Deliberately NOT called at module load: this module is statically
 * imported from `WalletDrawer.tsx` (every page, every visitor, Cloak
 * enabled or not - see `useCloakWithdraw()` in the resume-banner check), so
 * a top-level call would mutate the global `Uint8Array.prototype` for the
 * entire app on every page load regardless of the feature flag or whether
 * the user ever touches Cloak. Instead it's invoked lazily, once, right
 * before the one call path that actually needs it (`runPrivateWithdraw`'s
 * `transact()`/shield step below) - i.e. only when a user has actually
 * opted in and started a real private withdraw.
 */
function patchBigIntBufferMethods(): void {
  const proto = Uint8Array.prototype as unknown as Record<string, unknown>;
  const view = (buf: Uint8Array, offset: number) =>
    new DataView(buf.buffer, buf.byteOffset + offset, 8);
  if (typeof proto.readBigInt64LE !== 'function') {
    proto.readBigInt64LE = function (this: Uint8Array, offset = 0) {
      return view(this, offset).getBigInt64(0, true);
    };
  }
  if (typeof proto.readBigUInt64LE !== 'function') {
    proto.readBigUInt64LE = function (this: Uint8Array, offset = 0) {
      return view(this, offset).getBigUint64(0, true);
    };
  }
  if (typeof proto.writeBigInt64LE !== 'function') {
    proto.writeBigInt64LE = function (
      this: Uint8Array,
      value: bigint,
      offset = 0,
    ) {
      view(this, offset).setBigInt64(0, value, true);
      return offset + 8;
    };
  }
  if (typeof proto.writeBigUInt64LE !== 'function') {
    proto.writeBigUInt64LE = function (
      this: Uint8Array,
      value: bigint,
      offset = 0,
    ) {
      view(this, offset).setBigUint64(0, value, true);
      return offset + 8;
    };
  }
}

// ---- Pending-record persistence (D2 crash safety) --------------------------

/**
 * Storage seam so the React layer can inject a `localStorage`-backed
 * implementation while a Node driver injects a file- or memory-backed one.
 * Methods may be sync or async (both `localStorage` and file/DB backends fit).
 */
export interface PendingStore {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
  remove(key: string): void | Promise<void>;
}

export interface CloakPendingWithdraw {
  readonly stage: 'shielded';
  readonly walletAddress: string;
  readonly mint: string;
  readonly amountRaw: string;
  readonly recipient: string;
  readonly shieldSig: string;
  /**
   * `bytesToHex(serializeUtxo(utxo))` of the shielded output. The SDK's
   * `Utxo` type embeds `keypair.privateKey` (the UTXO spend key) alongside
   * `amount`/`blinding`/`mintAddress` - this is NOT a reference or a
   * capability-scoped token, it is the complete bearer secret needed to call
   * `fullWithdraw([utxo], anyRecipient, options)` directly and redirect the
   * shielded funds to an arbitrary address. Unlike the Cloak master
   * keypair (see `keys.ts`, always re-derived from a fresh wallet
   * signature, never persisted), this record IS spendable on its own:
   * reconstructing it requires neither `signMessage` nor the connected
   * wallet at all.
   *
   * ⚠️ SECURITY (D2, UPGRADED - encrypted at rest, not plaintext): the value
   * actually written to `store` under `pendingStoreKey()` is
   * `pendingCrypto.ts`'s AES-256-GCM ciphertext of this whole record's JSON,
   * never this field's raw hex - see `savePendingCloakWithdraw` /
   * `getPendingCloakWithdraw` below. That ciphertext protects against an
   * attacker who can read the storage entry ALONE (XSS, a malicious browser
   * extension, local device/backup access). It does NOT protect against an
   * attacker who both reads storage AND obtains the wallet's
   * `SIGN_IN_MESSAGE` signature (e.g. a malicious dApp that tricks the user
   * into re-signing it, or a compromised Privy session) - that signature
   * re-derives the same HKDF encryption key and decrypts the record just
   * like a real resume would. `outputUtxo` on a decrypted, in-memory record
   * is always the plaintext hex described above.
   */
  readonly outputUtxo: string;
}

function pendingStoreKey(walletAddress: string): string {
  return `cloak:pending:${walletAddress}`;
}

/**
 * Cheap existence check that does NOT decrypt the record, so it needs no
 * `masterSeed` (no wallet signature). Use this wherever only a boolean is
 * needed - the resume-banner condition, and the guard below against a
 * second `runPrivateWithdraw` starting while one is already pending -
 * so merely checking for a pending record never itself prompts a signature.
 */
export async function hasPendingCloakWithdraw(
  store: PendingStore,
  walletAddress: string,
): Promise<boolean> {
  const raw = await store.get(pendingStoreKey(walletAddress));
  return raw !== null;
}

/**
 * Decrypts and parses the pending record. Requires `masterSeed` - the same
 * `SIGN_IN_MESSAGE` signature bytes `deriveCloakKeys` already returns - to
 * re-derive the AES-GCM key, so callers must call `deriveCloakKeys` for this
 * wallet first (both `runPrivateWithdraw` and `resumePrivateWithdraw` do).
 * Throws if the stored value can't be decrypted or parsed (corrupted
 * storage, or a record written by a different wallet's key) rather than
 * silently returning null, so callers don't mistake "can't read" for
 * "nothing pending".
 */
export async function getPendingCloakWithdraw(
  store: PendingStore,
  walletAddress: string,
  masterSeed: Uint8Array,
): Promise<CloakPendingWithdraw | null> {
  const raw = await store.get(pendingStoreKey(walletAddress));
  if (!raw) return null;
  const plaintext = await decryptPendingRecord(masterSeed, raw);
  return JSON.parse(plaintext) as CloakPendingWithdraw;
}

async function savePendingCloakWithdraw(
  store: PendingStore,
  masterSeed: Uint8Array,
  record: CloakPendingWithdraw,
): Promise<void> {
  const encrypted = await encryptPendingRecord(
    masterSeed,
    JSON.stringify(record),
  );
  await store.set(pendingStoreKey(record.walletAddress), encrypted);
}

async function clearPendingCloakWithdraw(
  store: PendingStore,
  walletAddress: string,
): Promise<void> {
  await store.remove(pendingStoreKey(walletAddress));
}

// ---- Progress reporting -----------------------------------------------------

export type CloakWithdrawStage =
  | 'preflight'
  | 'deriving-keys'
  | 'shielding'
  | 'withdrawing'
  | 'done';

export type CloakProgressCallback = (
  stage: CloakWithdrawStage,
  detail?: string,
) => void;

// ---- Preflight ---------------------------------------------------------------

export type CloakPreflightReason =
  | 'unsupported-mint'
  | 'below-minimum-deposit'
  | 'insufficient-gas'
  | 'pending-withdraw-exists';

export class CloakPreflightError extends Error {
  readonly reason: CloakPreflightReason;

  constructor(reason: CloakPreflightReason, message: string) {
    super(message);
    this.name = 'CloakPreflightError';
    this.reason = reason;
  }
}

async function preflight(params: {
  connection: Connection;
  signerPublicKey: PublicKey;
  mint: PublicKey;
  amountRaw: bigint;
}): Promise<void> {
  const { connection, signerPublicKey, mint, amountRaw } = params;

  if (!isCloakSupportedMint(mint)) {
    throw new CloakPreflightError(
      'unsupported-mint',
      `${mint.toBase58()} is not a mint supported for private withdrawals.`,
    );
  }

  const isNativeSol = mint.equals(WSOL_MINT);
  if (isNativeSol && amountRaw < BigInt(MIN_DEPOSIT_LAMPORTS)) {
    throw new CloakPreflightError(
      'below-minimum-deposit',
      `Native SOL shields must be at least ${MIN_DEPOSIT_LAMPORTS} lamports (SDK minimum).`,
    );
  }

  const solBalance = BigInt(
    await connection.getBalance(signerPublicKey, 'confirmed'),
  );
  const requiredLamports =
    GAS_HEADROOM_LAMPORTS + (isNativeSol ? amountRaw : 0n);
  if (solBalance < requiredLamports) {
    const shortfallLamports = requiredLamports - solBalance;
    throw new CloakPreflightError(
      'insufficient-gas',
      `Wallet needs ${shortfallLamports} more lamports of SOL to cover gas${
        isNativeSol ? ' and the shield amount' : ''
      }.`,
    );
  }
}

// ---- Shared transact options -------------------------------------------------

/**
 * Exported (originally module-private) so `unshieldFromStore.ts` can build
 * the same `TransactOptions` shape for its relay-sponsored spends. `signer`
 * is optional for exactly that case: `TransactOptions.signTransaction` /
 * `depositorPublicKey` / `walletPublicKey` are all optional already, since
 * `partialWithdraw`/`fullWithdraw` on a purely-scanned note never need a
 * depositor signature (no deposit leg, no wallet involved at all).
 */
export function buildTransactOptions(params: {
  connection: Connection;
  programId: PublicKey;
  relayUrl: string;
  signer?: CloakSigner;
}): TransactOptions {
  const { connection, programId, relayUrl, signer } = params;
  return {
    connection,
    programId,
    relayUrl,
    signTransaction: signer?.signTransaction,
    depositorPublicKey: signer?.publicKey,
    walletPublicKey: signer?.publicKey,
    enforceViewingKeyRegistration: false,
    useChainRootForProof: shouldUseChainRootForProof(relayUrl),
  };
}

// ---- Relay commitment-cache retry (resume path only) ------------------------

/**
 * The relay's `/commitments` cache is filled by a background sync job, not
 * synchronously on every `/transact` - a commitment can legitimately be
 * on-chain before the cache has absorbed it (`buildMerkleTreeFromRelay`
 * surfaces this as an HTTP 503 "non-canonical"/"missing_prefix" error, not a
 * silent stale read). That's expected eventual-consistency lag, so give the
 * background job a bounded window to catch up before treating it as a real
 * failure. 6 attempts x 5s = 30s total, matching the "retry shortly" wording
 * this module already uses for the note-not-found case below.
 */
export async function withRelayCacheRetry<T>(fn: () => Promise<T>): Promise<T> {
  const maxAttempts = 6;
  const delayMs = 5000;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Resolves `utxo.index`/`utxo.commitment` against a freshly-built relay
 * Merkle tree, so `relayLeaves[utxo.index]` matches a spend's first submit
 * instead of relying on the SDK's index self-heal (see
 * `resumePrivateWithdraw` below for why that self-heal is the wrong
 * fallback for a reconstructed note). Mutates and returns the same `Utxo`
 * object. Exported for reuse by `unshieldFromStore.ts`, which spends notes
 * whose leaf index was only best-effort at discovery time
 * (`shieldedScan.ts`).
 */
export async function resolveUtxoLeafIndex(
  utxo: Utxo,
  cachedMerkleTree: MerkleTree,
  mintLabel: string,
): Promise<Utxo> {
  const commitment = await computeUtxoCommitment(utxo);
  const resolvedIndex = cachedMerkleTree.indexOf(commitment);
  if (resolvedIndex < 0) {
    throw new Error(
      `Shielded note (mint ${mintLabel}) not found in the pool's commitment tree - ` +
        'it may already be spent or the relay may still be indexing it. Retry shortly.',
    );
  }
  utxo.index = resolvedIndex;
  utxo.commitment = commitment;
  return utxo;
}

// ---- Orchestrator --------------------------------------------------------

export interface RunPrivateWithdrawParams {
  readonly signer: CloakSigner;
  readonly connection: Connection;
  readonly mint: PublicKey;
  readonly amountRaw: bigint;
  readonly recipient: PublicKey;
  readonly store: PendingStore;
  readonly onProgress?: CloakProgressCallback;
}

export interface CloakWithdrawResult {
  readonly shieldSig: string;
  readonly withdrawSig: string;
}

export async function runPrivateWithdraw(
  params: RunPrivateWithdrawParams,
): Promise<CloakWithdrawResult> {
  const { signer, connection, mint, amountRaw, recipient, store, onProgress } =
    params;
  const config = getCloakConfig();
  const programId = new PublicKey(config.programId);

  onProgress?.('preflight');
  // Guard against a second `runPrivateWithdraw` starting for this wallet
  // while an earlier one's pending record is still on disk (double-click,
  // a stale UI that missed `checkPending()`, a tab reload racing the shield
  // tx). Without this, `savePendingCloakWithdraw` below would silently
  // overwrite the first attempt's record - not fund-loss (the first note
  // stays deterministically recoverable via `deriveCloakKeys`), but the app
  // loses track of it and the resume banner would only ever resume the
  // second attempt.
  const existingPending = await hasPendingCloakWithdraw(
    store,
    signer.publicKey.toBase58(),
  );
  if (existingPending) {
    throw new CloakPreflightError(
      'pending-withdraw-exists',
      'A previous private withdraw for this wallet is still pending - resume or clear it before starting a new one.',
    );
  }
  await preflight({
    connection,
    signerPublicKey: signer.publicKey,
    mint,
    amountRaw,
  });

  onProgress?.('deriving-keys');
  const { utxoKeypair, masterSeed } = await deriveCloakKeys(signer.signMessage);

  onProgress?.('shielding');
  patchBigIntBufferMethods();
  const zeroInput = await createZeroUtxo(mint);
  const outputUtxo = await createUtxo(amountRaw, utxoKeypair, mint);

  const transactOptions = buildTransactOptions({
    connection,
    programId,
    relayUrl: config.relayUrl,
    signer,
  });
  const shieldResult: TransactResult = await transact(
    {
      inputUtxos: [zeroInput],
      outputUtxos: [outputUtxo],
      externalAmount: amountRaw,
      depositor: signer.publicKey,
    },
    {
      ...transactOptions,
      onProgress: (status) => onProgress?.('shielding', status),
    },
  );

  const shieldedUtxo = shieldResult.outputUtxos[0];
  if (!shieldedUtxo) {
    throw new Error('Shield transaction returned no output UTXO.');
  }

  await savePendingCloakWithdraw(store, masterSeed, {
    stage: 'shielded',
    walletAddress: signer.publicKey.toBase58(),
    mint: mint.toBase58(),
    amountRaw: amountRaw.toString(),
    recipient: recipient.toBase58(),
    shieldSig: shieldResult.signature,
    outputUtxo: bytesToHex(serializeUtxo(shieldedUtxo)),
  });

  onProgress?.('withdrawing');
  const withdrawResult = await fullWithdraw([shieldedUtxo], recipient, {
    ...transactOptions,
    cachedMerkleTree: shieldResult.merkleTree,
    onProgress: (status) => onProgress?.('withdrawing', status),
  });

  await clearPendingCloakWithdraw(store, signer.publicKey.toBase58());
  onProgress?.('done');

  return {
    shieldSig: shieldResult.signature,
    withdrawSig: withdrawResult.signature,
  };
}

// ---- Resume (crash safety) -----------------------------------------------

export interface ResumePrivateWithdrawParams {
  readonly signer: CloakSigner;
  readonly connection: Connection;
  readonly store: PendingStore;
  readonly onProgress?: CloakProgressCallback;
}

export async function resumePrivateWithdraw(
  params: ResumePrivateWithdrawParams,
): Promise<CloakWithdrawResult | null> {
  const { signer, connection, store, onProgress } = params;
  const walletAddress = signer.publicKey.toBase58();

  // Cheap existence check first (no decrypt, no signature) so resuming
  // never prompts `signMessage` when there is nothing pending to resume.
  const exists = await hasPendingCloakWithdraw(store, walletAddress);
  if (!exists) return null;

  const config = getCloakConfig();
  const programId = new PublicKey(config.programId);

  onProgress?.('deriving-keys');
  const { utxoKeypair, masterSeed } = await deriveCloakKeys(signer.signMessage);

  const pending = await getPendingCloakWithdraw(
    store,
    walletAddress,
    masterSeed,
  );
  if (!pending) return null;

  const shieldedUtxo: Utxo = await deserializeUtxo(
    hexToBytes(pending.outputUtxo),
  );
  if (utxoKeypair.publicKey !== shieldedUtxo.keypair.publicKey) {
    throw new Error(
      `Pending record for ${walletAddress} does not belong to the re-derived Cloak keys - refusing to resume.`,
    );
  }

  const recipient = new PublicKey(pending.recipient);
  const transactOptions = buildTransactOptions({
    connection,
    programId,
    relayUrl: config.relayUrl,
    signer,
  });

  onProgress?.('withdrawing');
  // Resuming after a real crash means the in-memory MerkleTree from the
  // original shield call is gone - there is no TransactResult.merkleTree to
  // reuse (unlike the happy path in runPrivateWithdraw). Per the SDK's own
  // cachedMerkleTree doc comment, omitting it forces a no-cache lookup path
  // that needs the relay's commitment sync to already be caught up
  // (`waitForCommitmentIndex`); calling fullWithdraw without either produced
  // a reproducible local proof failure (`ForceEqualIfEnabled` in the
  // withdraw circuit, entirely client-side - the relay log shows no
  // corresponding withdraw-quote request, confirming it never got past
  // local witness generation).
  //
  // Rebuilding via `buildMerkleTreeFromChain` (an unbounded
  // `getSignaturesForAddress` scan of the merkle-tree PDA) was tried first
  // and is wrong for this app: it folds *every* historical transaction the
  // PDA has ever seen into one flat leaves array, so on a long-lived
  // devnet/localnet fork the resulting index space has nothing to do with
  // the current on-chain tree's `next_index`. `fullWithdraw`'s internal
  // proof-building compares `relayLeaves[utxo.index]` against the note's
  // stored commitment; when the chain-scan tree disagrees, the SDK
  // "self-heals" by reassigning `utxo.index` to wherever the commitment
  // happens to sit in that historical scan (e.g. index 888) instead of the
  // small index it actually has post-reset - a later on-chain check then
  // rejects that bogus index against the real (small) `next_index`. The
  // SDK also disables this chain-scan path in browsers entirely
  // (`IS_BROWSER` guard), so a real browser session could never reach it -
  // this Node driver silently diverging onto a chain-scan-only code path
  // would have been its own bug independent of the index issue above.
  //
  // `buildMerkleTreeFromRelay` fetches the relay's canonical
  // `/commitments?mint=...` list and builds the same tree shape the SDK
  // uses for the happy path (`shieldResult.merkleTree`) and that a real
  // browser client would use - production-correct and immune to PDA scan
  // history. `repair: true` lets the relay self-heal a stale/sparse cache
  // before we read it (see the relay's `commitment_sync` background job).
  //
  // The relay's cache lags the chain by design (it is filled by a
  // background sync job, not synchronously on every transact) and the
  // resumed note's own shield may be the very transaction the cache hasn't
  // absorbed yet - `buildMerkleTreeFromRelay` throws (HTTP 503,
  // "non-canonical") rather than returning a tree it can't vouch for. That
  // is real, expected eventual-consistency lag (observed here needing
  // several retries on a heavily-churned local relay), not a signal the
  // note is lost, so it's worth a bounded retry before giving up.
  const mint = new PublicKey(pending.mint);
  const cachedMerkleTree = await withRelayCacheRetry(() =>
    buildMerkleTreeFromRelay(config.relayUrl, {
      mint,
      sync: true,
      repair: true,
    }),
  );

  // Resolve this note's leaf index against the relay tree we just built,
  // *before* calling fullWithdraw, so `relayLeaves[utxo.index]` matches on
  // the first attempt and the SDK's own self-heal (see above) never fires.
  await resolveUtxoLeafIndex(shieldedUtxo, cachedMerkleTree, pending.mint);

  let withdrawResult: TransactResult;
  try {
    withdrawResult = await fullWithdraw([shieldedUtxo], recipient, {
      ...transactOptions,
      cachedMerkleTree,
      onProgress: (status) => onProgress?.('withdrawing', status),
    });
  } catch (error) {
    if (error instanceof UtxoAlreadySpentError) {
      // The nullifier is already on-chain. Two distinct causes look
      // identical from here: (a) a *previous* resume attempt actually
      // succeeded and only `clearPendingCloakWithdraw` below never ran
      // (crash/tab-close between withdraw confirm and the localStorage
      // write), or (b) the note was spent by someone else entirely - see
      // the `CloakPendingWithdraw.outputUtxo` doc comment above: the
      // pending record itself is a bearer secret, so a stolen note is a
      // real possibility here, not a hypothetical. Deliberately NOT
      // auto-clearing the pending record or reporting success on this
      // path - that would silently mask a theft. Surface a distinct,
      // actionable error instead and leave the record in place so the
      // caller can verify the recipient's balance/history before deciding
      // whether to clear it.
      throw new Error(
        `This shielded note (mint ${pending.mint}) was already spent before this resume attempt. ` +
          `Check ${recipient.toBase58()}'s balance/transaction history to confirm whether the original withdraw ` +
          'already succeeded, or the note was spent by another party, before clearing this pending record.',
      );
    }
    throw error;
  }

  await clearPendingCloakWithdraw(store, walletAddress);
  onProgress?.('done');

  return {
    shieldSig: pending.shieldSig,
    withdrawSig: withdrawResult.signature,
  };
}
