#!/usr/bin/env bash
#
# Materialises the things the stack needs but that must NOT live in git:
# the two signing keys and the deployed program binary. Run by start-stack.sh;
# idempotent, so running it directly is harmless.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL="$HERE/.local"
mkdir -p "$LOCAL"

: "${CLOAK_SERVICES_DIR:?set CLOAK_SERVICES_DIR to a services checkout on release/ceremony-2026-08-07}"
MAINNET="${MAINNET_RPC_URL:-https://api.mainnet-beta.solana.com}"

die() { echo "error: $*" >&2; exit 1; }
# The relay BINARY comes from the ceremony checkout; its .env does not — that
# file is gitignored, so it lives in whatever services working copy you already
# have configured. They are usually different directories.
CLOAK_SERVICES_ENV="${CLOAK_SERVICES_ENV:-$CLOAK_SERVICES_DIR/.env}"
[[ -f "$CLOAK_SERVICES_ENV" ]] ||
  die "no services .env at $CLOAK_SERVICES_ENV - set CLOAK_SERVICES_ENV"

PROGRAM_ID="${CLOAK_PROGRAM_ID:-zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW}"

# ── range signer ─────────────────────────────────────────────────────────────
# Lives in services/.env and stays there. Extracted to a keypair file only
# because the CLI tooling wants a path; it is written under .local/, which is
# gitignored, and never copied into this repo's history.
if [[ ! -f "$LOCAL/range-signer.json" ]]; then
  python3 - "$CLOAK_SERVICES_ENV" "$LOCAL/range-signer.json" <<'PY'
import json, pathlib, re, sys
env, out = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
m = re.search(r"^RANGE_SIGNER_KEYPAIR='?(\[[^\]]*\])'?", env.read_text(), re.M)
if not m:
    sys.exit("RANGE_SIGNER_KEYPAIR not found in services/.env")
out.write_text(json.dumps(json.loads(m.group(1))))
PY
  chmod 600 "$LOCAL/range-signer.json"
  echo "    range signer: $(solana-keygen pubkey "$LOCAL/range-signer.json") (from services/.env)"
fi

# ── withdraw authorizer ──────────────────────────────────────────────────────
# v3 requires this to be DISTINCT from the range signer. It authorises nothing
# outside this throwaway ledger, so it is generated locally rather than shared.
if [[ ! -f "$LOCAL/withdraw-auth.json" ]]; then
  solana-keygen new --no-bip39-passphrase --silent --outfile "$LOCAL/withdraw-auth.json"
  echo "    withdraw authorizer: $(solana-keygen pubkey "$LOCAL/withdraw-auth.json") (generated)"
fi

# ── account fixtures ─────────────────────────────────────────────────
# PoolAuthorityConfig embeds the withdraw authorizer's pubkey, so the committed
# fixtures are templates: they are re-stamped with whatever key this machine
# generated above. Patched copies go to .local/accounts/ and the originals stay
# untouched, so a fixture in git never has to agree with a local key.
mkdir -p "$LOCAL/accounts"
python3 "$HERE/stamp-fixtures.py" \
  "$HERE/accounts" "$LOCAL/accounts" "$(solana-keygen pubkey "$LOCAL/withdraw-auth.json")"

# ── deployed program binary ──────────────────────────────────────────────────
# Dumped from mainnet, not vendored: the relay's provenance check pins its hash,
# so it has to be the real thing rather than a rebuild.
if [[ ! -f "$LOCAL/deployed.so" ]]; then
  echo "    dumping $PROGRAM_ID from mainnet..."
  solana program dump -u "$MAINNET" "$PROGRAM_ID" "$LOCAL/deployed.so" >/dev/null
fi
ACTUAL=$(sha256sum "$LOCAL/deployed.so" | cut -d' ' -f1)
EXPECTED="d0f68613a08d7e0913aea67d95f04598bc070911a0e84fedd43cc6bfa18e6cf6"
if [[ "$ACTUAL" != "$EXPECTED" ]]; then
  echo "warning: deployed program hash is $ACTUAL, expected $EXPECTED." >&2
  echo "         the program was redeployed; update the pins in start-relay.sh." >&2
fi
