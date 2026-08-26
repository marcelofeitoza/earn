#!/usr/bin/env bash
#
# Brings up the local Cloak v3 stack the demo and the e2e suite run against:
# a fresh-genesis validator carrying the real deployed program and real pool
# state, an address lookup table, and the rehearsal relay.
#
# Idempotent: it tears down whatever is already listening and starts clean.
# See README.md for prerequisites and for what each fixture is.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EARN="$(cd "$HERE/.." && pwd)"

PROGRAM_ID="${CLOAK_PROGRAM_ID:-zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW}"
RPC="${LOCAL_RPC_URL:-http://127.0.0.1:8899}"
RELAY_HEALTH="${LOCAL_RELAY_URL:-http://127.0.0.1:5500}/health"
MAINNET="${MAINNET_RPC_URL:-https://api.mainnet-beta.solana.com}"
PG_CONTAINER="${CLOAK_PG_CONTAINER:-cloak-postgres}"

# Deliberately NOT under /tmp: that is tmpfs on this machine, so the ledger
# would sit in RAM and take the validator down with it once it grew.
LEDGER="${CLOAK_DEMO_LEDGER:-/var/tmp/cloak-demo-ledger}"
LOGS="${CLOAK_DEMO_LOGS:-/var/tmp/cloak-demo-logs}"
mkdir -p "$LOGS"

die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "missing '$1' - see local-stack/README.md"; }

need solana-test-validator; need solana; need node; need python3; need curl; need docker

[[ -n "${CLOAK_SERVICES_DIR:-}" ]] ||
  die "set CLOAK_SERVICES_DIR to a services checkout on release/ceremony-2026-08-07"
export CLOAK_SERVICES_ENV="${CLOAK_SERVICES_ENV:-$CLOAK_SERVICES_DIR/.env}"
[[ -f "$CLOAK_SERVICES_ENV" ]] ||
  die "no services .env at $CLOAK_SERVICES_ENV - set CLOAK_SERVICES_ENV to your services working copy's .env"
[[ -x "$CLOAK_SERVICES_DIR/target/debug/relay" ]] ||
  die "no relay binary at \$CLOAK_SERVICES_DIR/target/debug/relay - build it first (README step 2)"

echo "==> bootstrapping keys and program binary"
"$HERE/bootstrap.sh"

# ── 1. validator ─────────────────────────────────────────────────────────────
# Pool, authority-config and merkle accounts are supplied from fixtures rather
# than cloned; everything else is cloned live from mainnet.
FIXTURES="$HERE/.local/accounts"
PATCHED=$(python3 -c '
import json, pathlib, sys
keys = []
for path in pathlib.Path(sys.argv[1]).glob("*.json"):
    account = json.loads(path.read_text())
    if not isinstance(account, dict) or "pubkey" not in account:
        sys.exit(f"{path.name} is not a validator account fixture")
    keys.append(account["pubkey"])
print(" ".join(sorted(keys)))' "$FIXTURES")
FILTER=$(echo "$PATCHED" | tr ' ' '|')
CLONE=$(grep -vE "^(${FILTER})$" "$HERE/clone-accounts.txt" | awk '{printf " --clone %s", $1}')

ACCOUNT_ARGS=""
for f in "$FIXTURES"/*.json; do
  pubkey=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['pubkey'])" "$f")
  ACCOUNT_ARGS+=" --account $pubkey $f"
done

# Kill by listening-port PID rather than by name: a pattern like "relay" also
# matches this script's own shell.
stop_port() {
  for p in $(ss -ltnp 2>/dev/null | grep -E ":$1\b" | grep -oP 'pid=\K[0-9]+' | sort -u); do
    kill -9 "$p" 2>/dev/null || true
  done
}

echo "==> stopping validator and relay"
# The relay must go first: it holds connections to the database dropped below.
stop_port 5500
stop_port 8899
stop_port 9900
sleep 5
rm -rf "$LEDGER"

echo "==> starting validator (ledger: $LEDGER)"
# shellcheck disable=SC2086
setsid nohup solana-test-validator \
  --ledger "$LEDGER" --reset --quiet --url "$MAINNET" \
  $ACCOUNT_ARGS $CLONE --clone-upgradeable-program "$PROGRAM_ID" \
  > "$LOGS/validator.log" 2>&1 < /dev/null &

for _ in $(seq 1 60); do solana -u "$RPC" slot >/dev/null 2>&1 && break; sleep 2; done
solana -u "$RPC" slot >/dev/null 2>&1 || die "validator did not come up - see $LOGS/validator.log"
echo "    validator up, slot $(solana -u "$RPC" slot)"

# The relay signs withdrawals with this key, so it needs lamports for fees.
WITHDRAW_AUTH_PUB=$(solana-keygen pubkey "$HERE/.local/withdraw-auth.json")
solana -u "$RPC" airdrop 100 "$WITHDRAW_AUTH_PUB" >/dev/null 2>&1 || true

# ── 2. address lookup table ──────────────────────────────────────────────────
# The ALT pinned in services/.env does not exist on mainnet and cannot survive
# --reset, and the relay fails closed when a configured table is missing. It
# never creates one itself, by design, so the stack has to.
echo "==> creating address lookup table"
(cd "$EARN" && node "$HERE/create-alt.mjs")
echo "    alt: $(cat "$HERE/alt.txt")"

# ── 3. relay ─────────────────────────────────────────────────────────────────
echo "==> resetting relay database"
# FORCE: a relay that died without closing its pool can leave sessions behind.
docker exec "$PG_CONTAINER" psql -U postgres \
  -c "DROP DATABASE IF EXISTS cloak WITH (FORCE);" >/dev/null
docker exec "$PG_CONTAINER" psql -U postgres -c "CREATE DATABASE cloak;" >/dev/null

echo "==> starting relay"
setsid nohup "$HERE/start-relay.sh" > "$LOGS/relay.log" 2>&1 < /dev/null &
for _ in $(seq 1 60); do curl -sf -m 3 "$RELAY_HEALTH" >/dev/null 2>&1 && break; sleep 3; done
curl -sf -m 10 "$RELAY_HEALTH" >/dev/null 2>&1 || die "relay did not come up - see $LOGS/relay.log"

curl -s -m 10 "$RELAY_HEALTH" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print("    relay:", d["status"])
for k, v in sorted(d["checks"].items()):
    print(f"      {k}: {v}")
'
echo
echo "stack is up. logs in $LOGS. next: cd $EARN && pnpm dev -p 3005"
