# Cloak private withdrawals — merge checklist

Status of PR [cloak-ag/earn#1](https://github.com/cloak-ag/earn/pull/1)
(`feat/cloak-private-withdraw-clean`), after the review + remediation pass.

**Recommendation: ready to come out of draft**, with
`NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED` left off until the sponsor ingress
exists (see [Blocked on a separate change](#blocked-on-a-separate-change)).

---

## 1. What shipped in this pass

### Fixed — blockers

#### 1.1 The feature flag now actually gates the bundle

`WalletDrawer` statically imported `useCloakWithdraw` → `privateWithdraw.ts` →
`@cloak.dev/sdk`, which has a top-level `import * as snarkjs from "snarkjs"`.
Turbopack therefore put the **proving stack and the drawer UI in the same
chunk**, loaded on every page that mounts the drawer, for every visitor, with
`NEXT_PUBLIC_CLOAK_ENABLED` unset.

Fix: an explicit SDK-free / SDK-coupled module boundary, with the SDK reached
only through `await import()` inside async callbacks.

| SDK-free (safe to import eagerly) | SDK-coupled (dynamic `import()` only) |
| --- | --- |
| `config.ts`, `hex.ts`, `pendingCrypto.ts`, `pendingFlags.ts`, `noteStore.ts`, `shieldedBalance.ts`, `compactNote.ts`, `relayErrors.ts`, `privySigner.ts`, `signerContext.tsx` | `keys.ts`, `noteCodec.ts`, `privateWithdraw.ts`, `shieldedScan.ts`, `unshieldFromStore.ts`, `sponsorShield.ts`, `sdkConstants.ts` |

Supporting changes: `config.ts` mirrors the four SDK constants it needs instead
of importing them, with `sdkConstants.ts` asserting at runtime that the mirrors
still match (called from every fund-moving entry point); `hex.ts` replaces the
SDK's hex helpers; `noteCodec.ts` holds the `Utxo`↔`StoredCloakNote`
conversions that `noteStore.ts` used to own; `pendingFlags.ts` holds the
storage keys and no-decrypt existence checks the drawer needs.

Measured, flag off, `next build` (Turbopack, Next 16.2.1):

| | Before | After |
| --- | --- | --- |
| Chunk holding the ZK/proving code | `13si6j1zs7c5q.js` — **also contains the drawer UI** | `06v~pot4_mu_o.js` — proving code only |
| Size | 440 KB raw / 112 KB gz | 376 KB raw / 94 KB gz |
| Lazy groups loading it | 39 (every route that mounts the drawer) | 4 (the `import()` sites) |
| Ever co-loaded with the drawer chunk | **Yes, in all 39** | **Never** |

Reproduce with the script in [§3.3](#33-bundle).

#### 1.2 Signer race silently disabled both entry points

`checkPending()` and `refresh()` both no-op while Privy's `useWallets()` is
still empty, but their effects depended only on `[isOpen]` / `[isOpen, view]`
and never re-ran. Reachable in production: `Header.tsx:136-147` opens the
drawer from a `#wallet` hash on mount with no `ready` gate, so a deep link
opens it before the wallet exists — the resume banner never appeared and the
balance stayed empty until the user closed and reopened the drawer.

Fix: `WalletDrawer.tsx` now depends on the signer and on the (signer-derived)
callback identities, and both `eslint-disable exhaustive-deps` comments are
gone rather than silenced.

#### 1.3 The scan was an RPC bomb, and it auto-ran

`getSignaturesForAddress` is called on the **program**, so all three mints saw
an identical signature stream — yet the scan ran once per mint, sequentially
`getTransaction`-ing the same transactions three times: up to **6,000 serial
round-trips** on a first scan, fired automatically on every drawer open.

Fix, in `shieldedScan.ts` and `useShieldedBalance.ts`:

- **One pass for all mints.** `scanForShieldedNotes` takes `mints[]`, walks the
  stream once, fetches each transaction once, and tests each decrypted blob
  against every mint's commitment set. Only the local Poseidon commitment is
  recomputed per mint — which is what assigns a blob to the right mint, since
  `computeCommitment` hashes the mint field.
- **Batched fetches.** `getTransactions` in batches of 100 replaces
  `getTransaction` per signature: ~20 batched calls instead of 2,000 serial.
- **Cache-first.** `refresh()` publishes the locally stored balance before any
  RPC, so the drawer renders instantly.
- **Throttled auto-scan.** The drawer calls `refresh({ auto: true })`, which
  skips the scan entirely within `SHIELDED_SCAN_THROTTLE_MS` (5 min). The
  manual Refresh button always scans.
- `unifiedFloorSlot` scans down to the **lowest** per-mint cursor, so the
  single pass cannot record coverage it did not achieve for a laggard mint.

Net: a first scan drops from ~6,000 serial calls to ~20 batched ones, and a
re-opened drawer costs zero.

#### 1.4 Private-balance section gated behind its own flag

The winner-side balance has no producer (see
[Blocked on a separate change](#blocked-on-a-separate-change)), so it is now
behind `NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED`, off by default and
requiring `NEXT_PUBLIC_CLOAK_ENABLED` as well. The private **withdraw** path —
the half that works end to end — is unaffected and ships on the main flag.

### Fixed — correctness and UX

- **The unshield checkpoint is no longer write-only.** `1c8afa780` claimed
  crash safety via a pre-spend checkpoint, but nothing read it. Added
  `resolvePendingCloakUnshield()`, which runs one reconciling scan and settles
  the checkpoint into `settled` / `not-submitted` / `indeterminate`, and
  `CloakUnshieldFlow` now blocks the form behind a recovery prompt while one
  is outstanding. It never reports success for a spend it could not confirm.
- **Double-spend guard on the unshield path.** `unshieldFromStore` refuses to
  start over an unresolved checkpoint, mirroring `runPrivateWithdraw`'s
  existing `pending-withdraw-exists` guard.
- **Fee-vs-amount guard.** Nothing enforced `amount > fee`, and the SDK's own
  `isWithdrawAmountSufficient` was unused. With `FIXED_FEE_LAMPORTS` at
  0.005 SOL against a 0.01 SOL minimum deposit, this is reachable with real
  input. Both paths now preflight on `isCloakAmountAboveFee`, both forms
  disable submit and explain why, and both now show **what the recipient
  actually receives** (`estimateCloakNetAmount`) instead of only the fee.
- **`withRelayCacheRetry` no longer retries everything.** It retried any error
  6 × 5 s, so a bad relay URL cost 30 s of spinner. Now gated on
  `isRelayCacheLagError` (503 / `non-canonical` / `missing_prefix`).
- **Config validation.** `isCloakEnabled()` returns false — with one dev
  console warning — when the flag is on but `RELAY_URL`/`PROGRAM_ID` are
  missing or malformed, instead of surfacing `Invalid public key input` on
  every drawer open. `cloakConfigProblems()` enumerates the causes.
- **Note-store write race.** A scan and an unshield both did read-modify-write
  on the same key across seconds of network work, so whichever saved last
  clobbered the other. `mutateNoteStore()` re-reads and replays immediately
  before writing; both call sites use it.
- **Truncated scans no longer read as "no balance".** `ShieldedScanResult`'s
  `complete` was discarded; `isPartial` is now surfaced and the empty state
  says "Scan incomplete" rather than confidently claiming nothing is there.
- **CSP derives the circuits origin** from `NEXT_PUBLIC_CLOAK_CIRCUITS_URL`
  instead of hardcoding `storage.googleapis.com`, so pointing it at a mirror
  is no longer silently blocked at proving time.
- **Failure state in the progress checklist.** `stageIndexFor` returned `-1`
  on error, blanking the whole list and losing the one signal that says how
  far the withdrawal got (notably whether funds had already moved). It now
  freezes at the furthest stage reached and marks it failed.
- **Dead exports removed:** `createMemoryNoteStorageBackend`,
  `CloakSignerProvider` (+ its sentinel), `loadCached`, and the duplicated
  wire-codec constants. `sponsorShieldToWinner` / `winnerReceivingAddress` are
  **kept deliberately** with `TODO(cloak-ingress)` markers — they are the
  designed ingress pair, not accidental leftovers.
- **`sponsorShield.ts` no longer ships to browsers.** The wire codec moved to
  `compactNote.ts` (shared with the scanner and the change-note path), so
  importing the scanner no longer drags the Node-only sponsor deposit — and
  its `transact` import — into the client bundle. `wireToBase64` also removes
  a `Buffer` dependency from the change-note path.

### Added — tests

No test infrastructure existed. Added `vitest` (dev dependency only),
`vitest.config.ts`, and `pnpm test` / `pnpm test:watch`.

**75 tests across 8 files**, all on the framework-free logic — no DOM, no
React, no RPC, no wallet:

| File | Covers |
| --- | --- |
| `hex.test.ts` | Byte-format compatibility with the SDK helpers it replaces; rejects malformed hex instead of silently writing zeroes |
| `compactNote.test.ts` | Wire round-trip, 112-byte envelope contract, wrong-recipient → `null` (never throws), tampered ciphertext rejected, envelope framing against overrun/implausible lengths |
| `pendingCrypto.test.ts` | Encryption at rest, fresh IV per call, wrong-seed and tampering rejection, recognisable error on a foreign payload |
| `noteStore.test.ts` | Reducer semantics, referential stability, spent notes not resurrected by rediscovery, case-insensitive commitments, `mutateNoteStore` merge-on-write, encryption at rest |
| `config.test.ts` | Per-mint fee model incl. the deliberate SPL divergence from the SDK, net-amount, fee-swallows-amount boundary, flag/env validation matrix |
| `shieldedScan.test.ts` | Signature partitioning, cursor advance/hold semantics, `unifiedFloorSlot` laggard-mint rule, batching |
| `relayRetry.test.ts` | Retries cache lag, does **not** retry config/client errors |
| `sdkConstants.test.ts` | Executes the drift guard against the real installed SDK — the one place the mirrored constants are actually verified |

Note the deliberate choice in `hex.test.ts`: the expected byte formats are
pinned literally rather than compared against the SDK at test time — a test
that imported the SDK would pass even if both sides drifted together.
`sdkConstants.ts` covers the numeric-drift case at runtime instead.

---

## 2. Blocked on a separate change

**The winner-side "Private balance" has no ingress.** `sponsorShieldToWinner`
(`sponsorShield.ts`) is the only thing that creates a winner-directed note, and
it has zero call sites anywhere in the workspace. Without a caller, a winner
can only ever hold notes their own unshield produced as change — a balance you
can only have if you already had one.

Wiring it up is a **server-side change with its own custody decision** (who
holds the funded sponsor `Keypair`; how a winner's `CloakReceivingAddress`
reaches the payout job; what happens when a winner has never published one),
which is why it is out of scope here rather than half-built.

Until then:

- `NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED` stays **off** in every
  environment. The section renders nothing and no scan runs.
- The ingress pair is kept and marked `TODO(cloak-ingress)` in
  `sponsorShield.ts` and `keys.ts`.
- The private **withdraw** path does not depend on any of this and can ship.

---

## 3. Pre-merge verification

### 3.1 Automated — all currently passing

```bash
pnpm check-types   # tsc --noEmit — clean
pnpm lint          # oxlint — 0 errors (41 pre-existing warnings, none in cloak/)
pnpm test          # vitest — 76 passed (hermetic)
pnpm test:e2e      # vitest — 14 passed (needs the local stack; see §3.4)
```

### 3.2 Build

```bash
DATABASE_URL=<real-url> pnpm build
```

Verified here up to `Collecting page data`, which needs a real database and
fails on Prisma for reasons unrelated to this PR (`engine type "client"
requires adapter or accelerateUrl`). **Client compilation and TypeScript both
pass.** Run once against a real `DATABASE_URL` before merging.

### 3.3 Bundle

The regression this guards against is silent: one plain `import` from an
eagerly-mounted component puts ~94 KB gzipped of proving code back on every
page. After any build, confirm the ZK chunk is never co-loaded with the drawer:

```bash
cd .next/static/chunks && python3 - <<'PY'
import pathlib, re
zk = next((f.name for f in pathlib.Path('.').glob('*.js')
           if 'groth16' in f.read_text(errors='ignore')), None)
drawer = next((f.name for f in pathlib.Path('.').glob('*.js')
               if 'Private balance' in f.read_text(errors='ignore')), None)
pat = re.compile(r'Promise\.all\(\[((?:"static/chunks/[^"]+",?)+)\]')
groups = {tuple(sorted(re.findall(r'static/chunks/([^"]+)', m.group(1))))
          for f in pathlib.Path('.').glob('*.js')
          for m in pat.finditer(f.read_text(errors='ignore'))}
print('zk chunk:', zk, '| drawer chunk:', drawer)
print('same chunk?          ', zk == drawer, '(must be False)')
print('ever co-loaded?      ', any(zk in g and drawer in g for g in groups),
      '(must be False)')
PY
```

Both must print `False`. If `zk == drawer` is `True`, something in the eager
graph imported `@cloak.dev/sdk` again — check for a non-`type` import in the
SDK-free column of the table in [§1.1](#11-the-feature-flag-now-actually-gates-the-bundle).

### 3.4 End-to-end suite (`pnpm test:e2e`) — 14 tests, flows A–E

Runs the **real** modules — no mocks — against a local `solana-test-validator`
with the shield-pool program deployed, a locally-built relay, and real Groth16
proving. A plain `Keypair` stands in for Privy, which is only possible because
every orchestrator takes an injected store and a `CloakSigner` shape rather
than reaching for `window`.

| Flow | Covered |
| --- | --- |
| A — private withdraw | Shield → relay withdraw; asserts stage sequence, pending record cleared, and that the recipient receives **exactly** `amount − estimateCloakFee(...)` |
| B — resume | Resume from persisted record alone; foreign-key record rejected; already-spent note reported (and record **not** cleared); no-op resume issues **zero** signature requests |
| C — scan | Sponsor pays a winner (`sponsorShieldToWinner`), winner discovers the note, values it, resolves its leaf index; re-scan is idempotent; a different winner's note does not decrypt |
| D — unshield | Recipient paid net of fee, input marked spent, change persisted, balance conserved, checkpoint cleared; fee-swallows-amount and over-balance both rejected before proving |
| E — checkpoint recovery | `not-submitted` (funds intact) and `settled` (spend landed) both settle and clear; null with no checkpoint; a new unshield is blocked while one is unresolved |

Flow C is also the only place `sponsorShieldToWinner` runs — it proves the
winner-side half works once an ingress exists.

**Setup is documented in `vitest.e2e.config.ts`.** The stack must be a chain
with **no prior history for the program**: a surfpool mainnet fork carries
`c1oak6…`'s old (pre-closure) mainnet transactions, and the relay re-derives
its commitment cache from chain history every pass, so it ingests ~34 stale
commitments, sees `local > chain`, and loops "resetting cached commitments and
cursor" forever. `solana-test-validator --reset` avoids this entirely.

### Still not covered

- **The React layer.** No component test infrastructure exists, so
  `WalletDrawer`, `CloakUnshieldFlow`, `CloakProgress` and `ShieldedBalance`
  are typecheck-only — including the signer-race fix (§1.2), which is still
  verified only by reading the dependency array.
- **The SPL fee model** (see §4). Attempted: created a local SPL mint,
  initialized its pool, and tried a sponsor deposit. It fails at the program
  with `0x1062 InvalidInstructionData`, with or without chain notes. On a
  mainnet fork this path is never exercised because the USDC/USDT pools arrive
  pre-initialized, so this looks like a gap in local SPL pool init rather than
  anything in this PR — but it means the SPL fee shape remains unverified.
- Privy/browser specifics: silent signing, the `#wallet` deep link, CSP under
  a real browser.

### 3.5 Manual — needs a wallet, a relay, and mainnet funds

Not automatable here; **none of these have been run.** Everything below needs a
funded Privy wallet against a live relay.

Private withdraw (`NEXT_PUBLIC_CLOAK_ENABLED=true`):

- [ ] USDC private withdraw end to end; recipient receives amount − fee, and it
      matches the "Recipient receives" figure shown pre-submit.
- [ ] Native SOL private withdraw end to end (exercises the fixed-fee branch
      and the `Buffer`/`readBigInt64LE` patch on the shield leg).
- [ ] Amount below the fee → submit disabled with the explanatory message; the
      orchestrator's `amount-below-fee` preflight also fires if called directly.
- [ ] Below `MIN_DEPOSIT_LAMPORTS` for SOL → `below-minimum-deposit`.
- [ ] Insufficient SOL for gas → `insufficient-gas` with the exact shortfall.
- [ ] Unsupported mint → toggle not offered.
- [ ] **Crash safety:** kill the tab between shield confirmation and withdraw.
      Reopen → resume banner appears (including on a `/#wallet` deep link into
      a cold session, which is the case 1.2 fixed) → Resume completes.
- [ ] Resume against an already-spent note → the explicit "already spent"
      error, and the pending record is **not** cleared.
- [ ] Bad `NEXT_PUBLIC_CLOAK_RELAY_URL` → fails fast, no 30 s retry stall.
- [ ] Flag off → no Cloak UI anywhere, and the network panel shows no
      snarkjs/circuits chunk on any page.

Private balance — only if enabling the flag in a test environment with a
manually-created sponsor deposit:

- [ ] Sponsor deposit is discovered by a scan and shows the right per-mint
      balance and note count.
- [ ] Unshield to a public recipient; change note persists and survives a
      reload.
- [ ] **Checkpoint recovery:** kill the tab mid-unshield, reopen → recovery
      prompt → "Check what happened" resolves to `settled` (spend landed) or
      `not-submitted` (it did not), and the balance matches the chain.
- [ ] Multi-note consolidation (>2 input notes) completes.
- [ ] Throttle: reopening the drawer within 5 minutes issues no scan RPC;
      Refresh always does.

### 3.6 Before merging

- [ ] Rebase — 3 commits behind `origin/main`, no conflicts.
- [ ] Confirm production env vars: `NEXT_PUBLIC_CLOAK_ENABLED`,
      `NEXT_PUBLIC_CLOAK_RELAY_URL`, `NEXT_PUBLIC_CLOAK_PROGRAM_ID`;
      `NEXT_PUBLIC_CLOAK_PRIVATE_BALANCE_ENABLED` **unset**.
- [ ] Re-confirm the SPL fee model (see [§4](#4-carried-assumptions)).

---

## 4. Rebased onto the v3 release line (2026-08-20)

Everything before this section was built and tested against `main` in
`programs`/`sdk`/`packages`. That was the wrong lineage: the
`release/ceremony-2026-08-07` branches are the v3 release line, they are
**divergent from `main` rather than behind it**, and `zh1eLd6r…` — the program
id this integration pins — is v3's, not `main`'s (`main` declares `c1oak6…`,
since closed on mainnet).

**The SDK is now consumed from a local build**, because the ceremony line is not
published: npm's newest is `0.1.8` (2026-07-12, main lineage) while ceremony has
commits through 2026-08-13 and ships no `dist/`.

```jsonc
// earn/package.json
"@cloak.dev/sdk": "file:../sdk"   // sibling checkout on release/ceremony-2026-08-07
```

Building it is a prerequisite for installing earn:

```bash
cd ../sdk && git checkout release/ceremony-2026-08-07 && npm install && npm run build
cd ../earn && pnpm install
```

⚠️ This must become a published dependency before merge. A `file:` path assumes
every developer and every CI runner has the sibling repo checked out on the right
branch, and nothing enforces it — a stale or missing `../sdk` fails at install,
or worse, silently builds against whatever that checkout happens to be.

### What the rebase changed

**Why it was mandatory, not cosmetic:** v3 added a `risk_nonce` PDA (H-01
one-time deposit guard). Every deposit npm `0.1.8` builds is missing it — SOL
needs 9 accounts (`[8]=risk_nonce`) against the 8 it sends, SPL needs 13
(`[12]=risk_nonce`) against 12 — so **every shield fails `MissingAccounts`**.
Flow A could not have worked at all. The SDK derives the nonce internally, so
upgrading the dependency is the whole fix for that.

| Area | Change |
| --- | --- |
| **SPL fee model** | v3 charges SPL a **fixed 0.45 token fee** plus the 0.3% variable rate (`DEFAULT_SPL_FIXED_FEE_RAW_UNITS = 450_000`). The previous model charged SPL variable-only, understating every USDC withdrawal by 0.45 USDC and admitting amounts the chain rejects. `estimateCloakFee` now applies `fixed + variable` for every pool kind. |
| **Minimum deposits** | Per-mint: `MIN_DEPOSIT_LAMPORTS` (0.01 SOL) and `MIN_DEPOSIT_SPL_BASE_UNITS` (1.00 token). Preflight checked only the SOL floor before, letting sub-minimum USDC shields through to fail at the program. |
| **Fees are per-pool now** | v3 stores a `FeeConfig` per pool (`PoolConfig`, created by the v3 migration). The mirrored constants are the initialisation defaults, so every figure this integration shows is an estimate — documented as such in `config.ts`. |
| **Note delivery** | Rewritten. v3 publishes recipient notes as a `CLKD1` SPL Memo on the `cloak_delivery_registry` PDA, sealed to `deriveViewingKeyFromNk(nk)`. The hand-rolled `compactNote.ts` (a `0x02`-framed envelope in instruction data, sealed to `view.pvk_hex`) was deleted — the format, the key, and the discovery surface were all wrong. |
| **Discovery** | `shieldedScan.ts` now calls the SDK's `scanRecipientDeliveryNotes` instead of paginating the program's whole history. It requires `ownerUtxoPublicKey` so the registry's *unauthenticated* declared commitment is bound by recomputation; carriers that fail that check are counted, never banked. |
| **Change notes** | `unshieldFromStore` no longer attaches an envelope to its spend — v3's relay accepts one **only on a shield-to-shield send** and 400s anything else, so the old change note would have been rejected and the change stranded. Outputs are now anchored with `createRecoverableDepositUtxo` + `chainNoteSalt`, recoverable from `nk` alone. |
| **Sponsor ingress** | Now necessarily **two transactions** (deposit-to-self, then a send carrying `recipientViewingPublicKey`), because v3 forbids a delivery envelope on a deposit. Still has no caller; see §2. |
| **Receiving address** | `CloakReceivingAddress.pvk_hex` → `viewing_pubkey_hex`, derived via `deriveViewingKeyFromNk`. Sealing to the old key produced a carrier the recipient's own scan could not open. |
| **Removed** | `compactNote.ts`, its test, `shieldedScan.test.ts` (its pagination helpers no longer exist), and `SHIELDED_SCAN_BACKFILL_SLOTS` (the registry sweep is not slot-bounded). |

### The fee model is now verified against live mainnet

**v3 is deployed at `zh1eLd6r…`** (confirmed 2026-08-25: `PoolConfig` exists for
all three pools — the account the v3 migration creates — and programData is
239KB against the pre-v3 172KB). So this integration targets what is actually
live, and the fee question that stood open since the first review is settled.

Read straight off mainnet:

| pool | fixed | variable | fee on 100 |
| --- | --- | --- | --- |
| wSOL | 0.005 SOL | 0.3% | 0.008 SOL (on 1 SOL) |
| **USDC** | **0.45** | 0.3% | **0.75 USDC** |
| USDT | 0.45 | 0.3% | 0.75 USDT |

That matches the rebased model exactly, and confirms the *previous*
variable-only model was wrong — it would have understated every USDC withdrawal
by 0.45.

`poolConfig.e2e.test.ts` asserts this continuously: it reads each pool's live
`FeeConfig` and checks both the mirrored constants and `estimateCloakFee`'s own
arithmetic against it. Read-only, needs no local stack or funds — just a
mainnet RPC — so it can run in CI. This closes the gap `sdkConstants.ts` cannot:
the SDK exports only the native-SOL half of the model, leaving
`DEFAULT_SPL_FIXED_FEE_RAW_UNITS` otherwise unguarded.

It also catches something a constant never could: v3 fees are **per-pool
configurable**, so an admin re-configuring a live pool away from the defaults
would break the UI estimate with no code change at all.

`MIN_DEPOSIT_SPL_BASE_UNITS` remains unverified — the minimum is not stored in
`PoolConfig`.

### Not re-verified after the rebase

The end-to-end suite has **not** been re-run since the rebase. The previous 14
passing tests were against the stale lineage, so they prove nothing about the
shipped path. **No flow has executed end-to-end against v3** — including flow A.

Now that v3 is live, the cheapest honest verification is a surfpool **mainnet
fork**: it supplies the real deployed program and real pool state, which was
impossible before (the fork carried a closed program). One manipulation is
needed — the pools' `range_signer` is Cloak's production signer, so a local run
must overwrite it via `surfnet_setAccount` before mocked risk quotes will
verify.

Still unproven regardless of that: **the entire React layer** (no component
test infrastructure; nobody has clicked the toggle), the browser `Buffer`
patch (it exists because Turbopack's shim crashes the shield step, and it has
only ever run under Node where it is a no-op), and **any USDC flow**, which has
never completed on any version.

## 4b. USDC verified end-to-end against the deployed v3 program (2026-08-25)

**A 100 USDC private withdrawal completed, and the recipient received exactly
99.25 USDC** — `100 − (0.45 fixed + 0.3% variable)`. The v3 SPL fee model is now
confirmed on chain by an actual transfer, not only by reading `PoolConfig`.

### The stack

A local ledger with real mainnet fidelity: `solana-test-validator` on a fresh
genesis, the **real deployed v3 program cloned from mainnet** (`zh1eLd6r…`,
239,032 B), the real pool / `PoolConfig` / `PoolAuthorityConfig` accounts, the
real USDC pool vault ATA, and the ceremony relay. Four local adaptations, each
unavoidable and none of which change program behaviour:

| Adaptation | Why |
| --- | --- |
| Fresh genesis (not a surfpool mainnet fork) | The relay refuses test fixtures against anything reporting a public-cluster genesis — *"a loopback URL in front of a public cluster is still a public cluster"*. |
| `range_signer` and `withdraw_authorizer` repointed to local keys | Production holds those keys. v3 also requires the two be **distinct**, so a separate authorizer key was generated. |
| Rehearsal relay build (`CLOAK_REHEARSAL_PROVENANCE=1` + `CLOAK_LOCAL_SOAK_PROVENANCE=1`) | The deployed binary is **not** the sealed `variant-ii` artifact the release relay pins (239,032 B / `d0f68613…` vs 252,456 B / `4dba1567…`), and no relay commit in history pins the deployed hash. This is the documented two-artifact policy, not a bypass — the local-soak path still verifies the deployed ELF, pinned to its real hash. |
| USDC merkle tree reset to empty | Cloning a live pool copies the tree *account* (2,260 leaves) without the transactions that built it, so a withdraw could not prove a path. Deposits are append-only and worked either way. |

### One v3 requirement this integration does not yet meet

Annotated in `buildTransactOptions` (`privateWithdraw.ts`).

**Private intake is authenticated.** `/transact` rejects an unsigned request:
*"Authenticated sender is required for private relay intake"*. The SDK signs
only when `depositorKeypair` is present, using the raw `secretKey`
(`nacl.sign.detached`) — there is **no wallet-adapter path**. A Privy embedded
wallet has no raw secret key, so the browser cannot authenticate. **This needs
an SDK change and cannot be fixed in Earn.**

A second requirement was reported here as a blocker on 2026-08-25 and was
**wrong**: the relay's *"Authenticated sender has no registered viewing key"*
was caused by this integration passing `enforceViewingKeyRegistration: false`,
which does not exempt the caller — it only stops the SDK registering for you.
The SDK's *internal* registration (`ensureViewingKeyRegistered` in
`core/transact.ts`) is correct and wallet-friendly: it prefers `signMessage` and
posts both `user_pubkey` and `viewing_key`. The flag is now gone and
`signMessage` is passed through, and registration succeeds from the browser
(relay logs `POST /viewing-key/challenge 200` then `POST /viewing-key/register
200`). It will work for a Privy signer too.

*(The separately exported `registerViewingKey` from `core/compliance-keys.ts`,
and `RelayService.registerViewingKey`, ARE broken against this relay — both post
`{ user_pubkey }` while `ViewingKeyChallengeRequest` also requires
`viewing_key`. This integration uses neither. Worth reporting upstream.)*

## 4c. The demo UI: a full private withdrawal through Earn's own components (2026-08-25)

`/earn/cloak-demo` runs Earn's **real** `WalletDrawer` / `WithdrawFundsFlow` /
`CloakProgress` against the local v3 stack, with a local-keypair signer standing
in for Privy (see the one blocker above). No mocked chain, no mocked relay: it
shields, proves and settles on the deployed program.

**Verified in the browser, twice:**

| Run | Amount | Fee quoted in the UI | Recipient received |
| --- | --- | --- | --- |
| Resume path (after a crash) | 100 USDC | ~0.75 USDC | **99.25 USDC** |
| Fresh path (from the form) | 75 USDC | ~0.675 USDC | **74.325 USDC** |

Both match `fixed 0.45 + 0.3% variable` exactly, and the second confirms the
crash-recovery banner ("You have a private withdrawal in progress" → Resume)
finishes a withdrawal whose shield leg had already landed.

### Five defects the browser run found — all fixed

Every one of these is invisible to a Node E2E and only appears in a real bundle
against a real stack.

1. **`confirmTransaction` could not subscribe, so transactions that landed were
   reported as failures.** `Connection` derives `wss://` from the RPC URL; when
   RPC is reached over a path that carries no websocket, confirmation silently
   degrades to polling and loses the race with blockhash expiry. It killed the
   SDK's supplemental-ALT creation (49 s, then *"has expired: block height
   exceeded"*), which in turn made the deposit exceed the packet limit and fail
   with the unhelpful *"encoding overruns Uint8Array"*. Fixed by honouring
   `NEXT_PUBLIC_RPC_WS_URL` (`wallet/utils/rpcEndpoint.ts`) — the same variable
   the app's own subscriptions already use. Same bug, same fix, in the demo
   faucet.

2. **The RPC URL could not carry a scheme.** Every call site did
   `` `https://${NEXT_PUBLIC_RPC_URL}` ``, which cannot address an endpoint that
   is not HTTPS. `rpcEndpoint()` honours a scheme when the value has one and is
   byte-identical for a production value that does not.

3. **`resumePrivateWithdraw` crashed with `bytes.readBigUInt64LE is not a
   function`.** `patchBigIntBufferMethods()` was called only before the shield
   leg; the withdraw leg needs it too, and a resume skips the shield entirely.

4. **The success screen showed blank "Sent to" and "Amount Sent" after a
   resume.** It read the form params, which are null on a resume.
   `CloakWithdrawResult` now carries `mint` / `amountRaw` / `recipient`, so the
   screen is correct from either entry point.

5. **A `useTokenList()` hook in `WithdrawFundsFlow` broke page hydration.** The
   drawer mounts its children whether or not it is open, so a hook that fails
   there takes the whole page down. Replaced with the non-hook
   `getTokenByMintAddress()` the same component already uses for symbols.

### One SDK defect the browser run found — worked around, not fixed

`core/relay-payload.ts` does `import { createHash, randomUUID } from 'crypto'`.
Bundlers polyfill that with `crypto-browserify`, which has `createHash` but
**not** `randomUUID`, so signing a relay request dies with *"...randomUUID is
not a function"*. The demo aliases `crypto` to a shim
(`src/shims/demo/node-crypto.js`) that re-exports the polyfill and fills in
`randomUUID` from Web Crypto.

Scope: demo-only today, because request signing runs only with a raw
`depositorKeypair`. **But it will block the Privy path the moment the SDK grows
a wallet-adapter route for request auth** — so it should be fixed in the SDK
(`globalThis.crypto.randomUUID()`, or `node:crypto` with a browser condition).

### Running it

**`local-stack/README.md` is the runbook** — prerequisites, cold start,
what each fixture is and why, and troubleshooting. In short:

```bash
export CLOAK_SERVICES_DIR=/path/to/services   # release/ceremony-2026-08-07
./local-stack/start-stack.sh                  # validator + fixtures + ALT + relay
cp local-stack/env.demo.example .env.local
pnpm dev -p 3005
```

Everything the stack needs is now in `local-stack/` and reproducible from a cold
start — verified by wiping `.local/` and rebuilding, which generates a *different*
withdraw authorizer and stamps it into the account fixtures. Keys and the dumped
program binary are materialised by `bootstrap.sh` into a gitignored directory and
are never committed.

## 4d. The e2e suite, re-verified against the v3 stack (2026-08-25)

Three of four suites pass; the fourth is a flow already known to be blocked.

| Suite | Result |
| --- | --- |
| `privateWithdraw.e2e.test.ts` | ✅ 1/1 — full SOL shield → withdraw |
| `resumeWithdraw.e2e.test.ts` | ✅ 4/4 — crash recovery |
| `poolConfig.e2e.test.ts` | ✅ 4/4 — on-chain fee model |
| `shieldedBalance.e2e.test.ts` | ❌ 1/9 — sponsor-paid shielding (§2, blocked) |

Getting there took three fixes, two of them real defects:

1. **The harness could not authenticate relay intake.** `keypairSigner()` never
   set `keypair`, so `depositorKeypair` was undefined and every withdraw died on
   v3's 401. One line; the suite had been unrunnable against v3 since the rebase.

2. **`setCircuitsPath('')` clobbered the SDK's own circuits base.** Two e2e files
   called it unconditionally with an unset env var, and every proof then failed
   with *"no circuits base is configured"*. Production code
   (`privateWithdraw.ts`, `sponsorShield.ts`) already guarded this correctly;
   the harnesses now do too. **Worth knowing:** passing an empty string is worse
   than not calling it at all.

3. **The sponsor flow suppressed its own viewing-key registration** — the same
   `enforceViewingKeyRegistration: false` bug fixed in `privateWithdraw.ts`,
   still present in `sponsorShield.ts`. Removed; the relay now accepts the
   sponsor's intake. The remaining failures are in the shield-to-shield delivery
   leg, which is the part §2 documents as needing sponsor custody.

## 4e. Two things the demo made obvious (2026-08-25)

### The transaction link pointed at the wrong chain

`TransactionDetails.tsx` hardcoded `https://solscan.io/tx/<sig>` in both places
it links a signature. That is a **mainnet** link regardless of the cluster the
build talks to, so after a withdrawal anywhere else it opens "transaction not
found" — which reads as a failed payout rather than a wrong link. On a local
validator it can never work at all: Solscan cannot index a private ledger.

`wallet/utils/explorer.ts` now derives the link from the configured RPC:

| RPC | Link |
| --- | --- |
| Hosted, mainnet | `solscan.io/tx/<sig>` — **unchanged** |
| Hosted, `NEXT_PUBLIC_PAYMENT_CLUSTER` set | `solscan.io/tx/<sig>?cluster=…`, matching the sponsor dashboard's existing convention |
| Loopback | `explorer.solana.com/tx/<sig>?cluster=custom&customUrl=…` — Solana Explorer fetches over RPC from the viewer's own browser, so it can reach localhost |

The button label follows the destination, so it cannot say "View on Solscan"
while pointing at Explorer. Covered by `explorer.test.ts` (5 tests). `vitest`'s
include glob was widened from `cloak/**` to `wallet/**` to pick it up.

### Why the demo signs with a local keypair, and what that hides

Worth being explicit, because it looks like a shortcut and is not.

Earn's payout wallet is a **Privy embedded wallet** — provisioned silently on
login, with no connect-a-wallet step. The browser-extension adapters
(Phantom/Solflare in `context/SolanaWallet.tsx`) are mounted only in
`layouts/Sponsor.tsx`, for sponsors paying out. So "connect your extension" is
not a flow the winner's wallet has.

But the deeper reason is §4b's blocker. Connecting a real wallet — extension or
embedded — would get **partway**:

| Leg | Signed by | With a real wallet |
| --- | --- | --- |
| Shield / deposit | the user's wallet, tx submitted directly | ✅ works |
| Withdraw | a signed `/transact` request to the relay | ❌ 401 |

The relay requires `sender` + `auth_signature` on private intake
(`relay/src/api/request_auth.rs`), and the SDK produces that signature **only**
from a raw secret key (`nacl.sign.detached(message, keypair.secretKey)` in
`core/relay-payload.ts`). No extension will ever hand over a secret key, and a
Privy embedded wallet does not expose one either.

**The protocol is not the problem — the SDK is.** The relay verifies an Ed25519
signature over a canonical message, which is exactly what `signMessage` returns.
Making `signRelayRequest` accept a `signMessage` callback (as
`ensureViewingKeyRegistered` already does) unblocks Phantom and Privy in one
change. Until then, a local keypair is the only signer that can finish a private
withdrawal, which is why the demo uses one.

## 4f. The signer blocker is fixed (2026-08-25)

§4b called wallet-based intake auth "not fixable in Earn". Correct — it was
fixable in the SDK, and now is. **A signer exposing no private key completes a
full private withdrawal**: 60 USDC in through Earn's real UI, recipient received
59.37.

### What Privy can and cannot do

| Capability | Verdict |
| --- | --- |
| `signMessage` returning a raw Ed25519 signature over the given bytes | ✅ yes — Solana signs raw bytes, unlike EVM's prefixing |
| Programmatic access to the private key | ❌ never — export assembles the key on a separate origin so **neither the app nor Privy** can read it |
| Server-side signing (delegated actions / session signers) | ✅ but returns signatures, not keys — same shape as `signMessage` |

So no workaround could ever hand the SDK a `Keypair`. The question was only
whether the *relay* needs one. It does not: it verifies a plain Ed25519
signature over a canonical message (`relay/src/api/request_auth.rs`). The
constraint was entirely in the SDK's API shape.

### The SDK change

In `sdk/` (uncommitted, for review):

- `core/relay-payload.ts` — split the challenge out of the signing
  (`buildRelayRequestAuthChallenge`) and added
  `signRelayRequestWithSigner(..., signMessage)`, which validates the returned
  signature is 64 bytes so a wallet that wraps or prefixes the message fails
  loudly instead of producing a rejected request.
- `core/transact.ts` — `submitTransactToRelay` accepts `signMessage` +
  `senderPublicKey` and uses them when there is no `depositorKeypair`;
  `transact()` plumbs them from `TransactOptions`.
- `requestNonce()` replaces the `randomUUID` import from `"crypto"`. That import
  was **static**, so its mere presence broke browser builds ("Export randomUUID
  doesn't exist in target module") whether or not it was called. Web Crypto has
  it in browsers and Node >= 19.

Earn's demo-only `crypto` shim is deleted as a result — the SDK no longer needs
propping up in a browser.

### What changed in Earn

`CloakSigner` no longer has a `keypair` member **at all**, and
`buildTransactOptions` no longer passes `depositorKeypair`. The raw-key path is
gone from the integration, so no code path exists that production could not take
— the demo signer, the e2e harness and a Privy wallet now expose exactly the
same surface.

⚠️ This makes Earn depend on an SDK carrying the change. Against an older build
the withdraw leg fails with *"Authenticated sender is required for private relay
intake"*.

### Verified

| Check | Result |
| --- | --- |
| Headless, signer with no keypair | ✅ recipient received 99.25 USDC |
| Earn's real UI, signer with no keypair | ✅ recipient received 59.37 USDC of 60 |
| `privateWithdraw.e2e` + `resumeWithdraw.e2e` | ✅ 5/5 |
| Unit suite | ✅ 54/54 |

**Note for whoever runs this:** pnpm *copies* a `file:` dependency at install
time, so rebuilding `sdk/` does not reach `earn/node_modules` on its own. After
`npm run build` in `sdk/`, copy `dist/` into the pnpm store path or reinstall,
or you will be testing a stale bundle.

## 5. Defects the end-to-end run found

Both were found by running real code against a real stack, and both are fixed.
They predate the v3 rebase but survive it — the code paths still exist.

**A shield→withdraw race in the primary flow.** `runPrivateWithdraw` passed
`cachedMerkleTree: shieldResult.merkleTree` straight to `fullWithdraw`. That
tree reflects the relay's commitment cache at shield time; the relay fills it
from a background job every ~5s, so a withdraw fired immediately after a shield
routinely ran while the cache was behind, and the SDK aborted with *"note index
is stale"*. Reproduced on a clean, in-sync stack: the same code passed or failed
purely on sync timing. The resume path already defended against this; the happy
path did not. Both now rebuild from the relay and re-resolve the leaf index
under one retry.

**An over-narrowed retry predicate (mine).** §1 narrowed `withRelayCacheRetry`
to 503/`non-canonical`/`missing_prefix`. The relay also signals lag with
*"Relay returned no commitments"*, and `resolveUtxoLeafIndex` throws *"not found
in the pool's commitment tree"* for the same reason. Both are now retryable,
with regression tests. As first written, a resume straight after a shield would
have failed outright where the original blanket retry recovered.

## 6. Found while running the local stack

**`setCircuitsPath()` is a no-op in `@cloak.dev/sdk` 0.1.8.** Its
`resolveCircuitsUrl` returns the hardcoded GCS `DEFAULT_CIRCUITS_URL` from
*both* branches:

```js
function resolveCircuitsUrl(circuitsPath) {
  if (circuitsPath.trim() !== "" && circuitsPath.trim() !== DEFAULT_CIRCUITS_URL) {
    return DEFAULT_CIRCUITS_URL;   // <- both branches
  }
  return DEFAULT_CIRCUITS_URL;
}
```

Consequences for this PR, all currently dead weight that reads as working
configuration:

- `NEXT_PUBLIC_CLOAK_CIRCUITS_URL` cannot change which circuits are used.
- The module-load `setCircuitsPath()` calls in `privateWithdraw.ts` and
  `sponsorShield.ts`, and the long "module-instance gotcha" comment above
  them, have no effect on this SDK version.
- The CSP circuits-origin derivation added in §1 is inert (harmless — the only
  origin ever contacted is `storage.googleapis.com`, already allow-listed).

Decide one of: pin the SDK version and delete the env var plus the
`setCircuitsPath` calls; or keep them and add a comment stating they are
inert pending an SDK fix. Do not leave it implying it works.

**A failed `/range-quote` degrades badly in the browser.** When the relay
cannot produce a risk quote, the SDK's deposit path falls back to
`buildMerkleTreeFromChain` — which it disables in browsers via its
`IS_BROWSER` guard. So a relay-side Range outage surfaces in Node as a very
slow chain scan and in the browser as an outright failure. Worth a monitored
alert on `/range-quote` before enabling the feature for users.

## 7. Local environment side effects (action needed)

`programs/scripts/*` rewrote **`services/.env`**'s `RELAY_TX_ALT_ADDRESSES`
during pool setup — that is the script's own behaviour, not an edit I made,
but the file is gitignored so the original value could not be restored. It now
reads `35QHY7vAuAs1Tj6Y7vS9HFcVPUNfdZNBoYZfg9GZ7ATQ`, an address lookup table
that existed only on the throwaway local validator. **Restore your previous
value before running the relay against devnet/mainnet.**

Everything else was reverted: the SDK patch (`node_modules`), `programs/Cargo.lock`,
the scratch directory, and all local services (validator, relay, circuits
server, `cloak-postgres`) are stopped. `programs/` and `services/` report no
tracked modifications.

## 8. Files added in this pass

| File | Purpose |
| --- | --- |
| `src/features/wallet/cloak/hex.ts` | SDK-free hex codec |
| `src/features/wallet/cloak/pendingFlags.ts` | Storage keys + no-decrypt existence checks |
| `src/features/wallet/cloak/noteCodec.ts` | SDK-coupled `Utxo`↔note conversions |
| `src/features/wallet/cloak/compactNote.ts` | Shared compact-note wire codec |
| `src/features/wallet/cloak/relayErrors.ts` | Retryable-relay-error predicate |
| `src/features/wallet/cloak/sdkConstants.ts` | Runtime drift guard for mirrored constants |
| `src/features/wallet/cloak/*.test.ts` | 76 unit tests |
| `src/features/wallet/cloak/*.e2e.test.ts` + `localStack.e2e.ts` | 14 end-to-end tests, flows A–E |
| `vitest.e2e.config.ts` | End-to-end runner config |
| `vitest.config.ts` | Test runner config |
| `CLOAK_MERGE_CHECKLIST.md` | This document |
