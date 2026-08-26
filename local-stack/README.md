# Local Cloak v3 stack

Everything needed to run Earn's Cloak integration — the demo at
`/earn/cloak-demo` and the `pnpm test:e2e` suite — against the **real deployed
v3 program** on a local ledger.

Nothing here is a mock. The program is the binary dumped from mainnet, the pools
and their `PoolConfig` / `PoolAuthorityConfig` are the real accounts, and the
relay is the ceremony build. A private withdrawal started here is proven and
settled the same way it would be on mainnet.

---

## 1. Prerequisites

| Tool | Notes |
| --- | --- |
| `solana`, `solana-test-validator`, `solana-keygen` | Agave 2.2.x |
| `node` ≥ 20, `pnpm` | for Earn and the ALT script |
| `python3` with `base58` | fixture stamping (`pip install base58`) |
| `docker` | Postgres for the relay |
| Rust toolchain | to build the relay |

You also need:

- **A `services` checkout on `release/ceremony-2026-08-07`**, with its `.env`
  present (the range signer key is read from there and never copied into this
  repo). Point `CLOAK_SERVICES_DIR` at it.
- **Postgres** reachable as the relay expects. The scripts default to a
  container named `cloak-postgres` on port 5544:

  ```bash
  docker run -d --name cloak-postgres -p 5544:5432 \
    -e POSTGRES_PASSWORD=postgres postgres:16
  ```

  Override with `CLOAK_PG_CONTAINER` / `CLOAK_RELAY_DATABASE_URL`.
- **Outbound access to mainnet RPC** on first run: the stack clones live
  accounts and dumps the program. Set `MAINNET_RPC_URL` to a private endpoint if
  the public one rate-limits you.

## 2. Build the relay (once)

The deployed program is **not** the sealed release artifact, so a release relay
build refuses to talk to it. Build the rehearsal variant:

```bash
cd "$CLOAK_SERVICES_DIR"
CLOAK_REHEARSAL_PROVENANCE=1 cargo build --bin relay      # debug profile only
```

`start-relay.sh` then runs it with `CLOAK_LOCAL_SOAK_PROVENANCE=1`, which still
verifies the ELF actually deployed on the ledger, pinned to its real hash. This
is the documented two-artifact path, not a bypass.

## 3. Bring the stack up

```bash
export CLOAK_SERVICES_DIR=/path/to/services
./local-stack/start-stack.sh
```

That will:

1. run `bootstrap.sh` — extract the range signer from `services/.env`, generate
   a withdraw authorizer, dump the program from mainnet, and stamp the account
   fixtures (all into `.local/`, which is gitignored);
2. start `solana-test-validator` on a **fresh genesis**, with the fixtures
   applied and everything else cloned from mainnet;
3. create an address lookup table and record it in `alt.txt`;
4. drop and recreate the relay database;
5. start the relay and print its health checks.

It finishes when the relay reports `status: ok`. Logs go to
`/var/tmp/cloak-demo-logs`.

To restart only the relay: `./local-stack/start-relay.sh`.

## 4. Run the demo

```bash
cp local-stack/env.demo.example .env.local     # first time only
pnpm dev -p 3005
open http://localhost:3005/earn/cloak-demo
```

The sidebar shows validator and relay health, the program id, the demo wallet,
and faucets for SOL and USDC. Click **+500 USDC**, open the wallet, choose
**Withdraw**, turn on **Withdraw privately via Cloak**, and submit.

Nothing is stored server-side: the demo wallet and its shielded notes live in
`localStorage`, and **New demo wallet** clears them.

## 5. Run the e2e suite

```bash
pnpm test:e2e
```

It targets the same stack (`E2E_RPC_URL`, `E2E_RELAY_URL`, `E2E_PROGRAM_ID`
override the defaults). Start from a **freshly reset stack** — the suite shields
real notes, so a second run against the same ledger sees the first run's tree.

Current state against the stack this directory builds, verified 2026-08-25:

| Suite | Result |
| --- | --- |
| `privateWithdraw.e2e.test.ts` | ✅ 1/1 — full SOL shield → withdraw |
| `resumeWithdraw.e2e.test.ts` | ✅ 4/4 — crash recovery |
| `poolConfig.e2e.test.ts` | ✅ 4/4 — on-chain fee model |
| `shieldedBalance.e2e.test.ts` | ❌ 1/9 — sponsor-paid shielding |

The `shieldedBalance` failures are **not** a stack problem: they exercise
sponsor-paid shielding, which is the flow `CLOAK_MERGE_CHECKLIST.md` § "Blocked
on a separate change" documents as needing a sponsor-owned Cloak identity that
Earn does not have. They fail in the shield-to-shield delivery leg
(`sponsorShield.ts` step 2). Do not read them as a broken environment.

If every proof-generating test fails with *"no circuits base is configured"*,
set `NEXT_PUBLIC_CLOAK_CIRCUITS_URL` to a base serving the 0.2.0 bundle — or
leave it empty, which is what the passing runs do. Note that the copy in
`packages/artifacts` does **not** satisfy the SDK's integrity check: its zkey
matches but its `transaction.wasm` does not.

---

## What is in here

| Path | Committed? | What it is |
| --- | --- | --- |
| `start-stack.sh` | ✅ | Brings the whole stack up. Idempotent. |
| `start-relay.sh` | ✅ | Runs the ceremony relay against the local ledger. |
| `bootstrap.sh` | ✅ | Materialises keys, program binary and stamped fixtures. |
| `stamp-fixtures.py` | ✅ | Writes the local withdraw authorizer into the fixtures. |
| `create-alt.mjs` | ✅ | Builds the lookup table the relay validates at startup. |
| `accounts/*.json` | ✅ | Pool, authority-config, merkle and token fixtures. |
| `clone-accounts.txt` | ✅ | Mainnet accounts cloned verbatim. |
| `env.demo.example` | ✅ | The `.env.local` the demo expects. |
| `.local/` | ❌ gitignored | Keys, `deployed.so`, stamped fixtures. |
| `alt.txt` | ❌ gitignored | Recreated per ledger. |

### Why the fixtures exist

Four things cannot simply be cloned from mainnet, and each is load-bearing:

| Fixture | Why it is patched |
| --- | --- |
| `pool-*.json` | `range_signer` is repointed to the local key — production holds the real one. |
| `authcfg-*.json` | `withdraw_authorizer` is repointed to the local key. v3 requires it to be **distinct** from the range signer, which is why `bootstrap.sh` generates a second key. |
| `merkle-*.json` | Reset to an empty tree. Cloning a live pool copies the tree *account* (884 and 2,260 leaves) without the transactions that built it, so a withdraw could never prove a path — and the relay spins forever trying to rebuild its cache from history that does not exist locally. |
| `usdc-ata.json`, `faucet-*.json` | Seed a USDC faucet so a browser-generated wallet can be funded without out-of-band setup. Local-only, worthless keys. |

A fresh genesis is required rather than a surfpool mainnet fork: the relay
refuses test fixtures against anything reporting a public-cluster genesis, and a
fork also carries the program's pre-closure mainnet history.

---

## Troubleshooting

**`relay did not come up`** — check `/var/tmp/cloak-demo-logs/relay.log`.

- `Configured ALT ... is unavailable` — the ledger was reset without rerunning
  `create-alt.mjs`. Rerun `start-stack.sh`.
- `Configured ALT union is missing N required protocol address(es)` — the pool
  set changed; add the addresses to `create-alt.mjs`.
- `program_provenance` failing — the program was redeployed. `bootstrap.sh`
  warns when the dumped hash no longer matches; update the pins in
  `start-relay.sh`.

**Relay logs `cache is behind chain ... escalating to the authoritative rebuild`
in a loop** — a merkle fixture was not applied, so a pool tree has leaves whose
transactions do not exist locally. Confirm both trees report `next_index = 0`:

```bash
curl -s http://127.0.0.1:8899 -H 'content-type: application/json' -d '{
  "jsonrpc":"2.0","id":1,"method":"getProgramAccounts",
  "params":["zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW",
            {"encoding":"base64","dataSlice":{"offset":32,"length":8},
             "filters":[{"dataSize":4312}]}]}'
```

**The validator dies under memory pressure** — the ledger must not sit on
`tmpfs`. `CLOAK_DEMO_LEDGER` defaults to `/var/tmp`; keep it off `/tmp`.

**A withdrawal fails with `has expired: block height exceeded`, or the deposit
fails with `encoding overruns Uint8Array`** — the browser has no websocket to
the validator, so confirmations fall back to polling and lose the race with
blockhash expiry. Make sure `NEXT_PUBLIC_RPC_WS_URL` is set (see
`env.demo.example`).

**Clicks in the demo appear to do nothing** — if you are driving the page
through CDP rather than by hand, the drawer's slide-in animation only advances
while the tab paints. Take a screenshot to force a frame, or interact with the
tab focused.
