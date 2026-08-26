/**
 * Storage keys and existence checks for the two crash-recovery records this
 * feature writes, with NO `@cloak.dev/sdk` import.
 *
 * Two reasons this is its own module rather than living beside the records it
 * describes (`privateWithdraw.ts` / `unshieldFromStore.ts`):
 *
 * 1. Bundling. The wallet drawer's resume banner needs to know "is anything
 *    pending?" on every open. If that answer came from `privateWithdraw.ts`,
 *    the drawer would statically import the SDK and pull the whole proving
 *    stack into every page - see `config.ts`'s module comment.
 *
 * 2. No signature prompt. Both records are encrypted with a key derived from
 *    the wallet's `SIGN_IN_MESSAGE` signature, but their mere *existence* is
 *    a plain key lookup. Keeping the existence check separate from the
 *    decrypting reader makes it structurally impossible for a "do we need to
 *    show the banner?" check to trigger a wallet signature.
 */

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

export function pendingWithdrawStoreKey(walletAddress: string): string {
  return `cloak:pending:${walletAddress}`;
}

export function pendingUnshieldStoreKey(walletAddress: string): string {
  return `cloak:pending-unshield:${walletAddress}`;
}

/**
 * Cheap existence check for a pending shield->withdraw that never completed.
 * Does NOT decrypt, so it needs no `masterSeed` and never prompts a
 * signature. Used by the resume banner and by `runPrivateWithdraw`'s guard
 * against starting a second withdraw over an unfinished one.
 */
export async function hasPendingCloakWithdraw(
  store: PendingStore,
  walletAddress: string,
): Promise<boolean> {
  const raw = await store.get(pendingWithdrawStoreKey(walletAddress));
  return raw !== null && raw !== undefined;
}

/**
 * Cheap existence check for an unshield that was submitted but whose local
 * bookkeeping never finished. Same no-decrypt, no-signature properties as
 * `hasPendingCloakWithdraw`.
 */
export async function hasPendingCloakUnshield(
  store: PendingStore,
  walletAddress: string,
): Promise<boolean> {
  const raw = await store.get(pendingUnshieldStoreKey(walletAddress));
  return raw !== null && raw !== undefined;
}

/**
 * `localStorage`-backed `PendingStore` for the browser app. SSR-safe (no-op
 * reads/writes when `window` is unavailable).
 */
export function createLocalStoragePendingStore(): PendingStore {
  return {
    get: (key) =>
      typeof window === 'undefined' ? null : window.localStorage.getItem(key),
    set: (key, value) => {
      if (typeof window !== 'undefined')
        window.localStorage.setItem(key, value);
    },
    remove: (key) => {
      if (typeof window !== 'undefined') window.localStorage.removeItem(key);
    },
  };
}
