#!/usr/bin/env bash
#
# Runs the ceremony relay against the local validator, in its "local soak"
# provenance mode. Invoked by start-stack.sh; safe to run on its own to restart
# just the relay.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${CLOAK_SERVICES_DIR:?set CLOAK_SERVICES_DIR to a services checkout on release/ceremony-2026-08-07}"

# The binary comes from the ceremony checkout; its .env is gitignored and lives
# in whatever services working copy you already have configured.
CLOAK_SERVICES_ENV="${CLOAK_SERVICES_ENV:-$CLOAK_SERVICES_DIR/.env}"

cd "$CLOAK_SERVICES_DIR"
set -a; . "$CLOAK_SERVICES_ENV"; set +a

export DATABASE_URL="${CLOAK_RELAY_DATABASE_URL:-postgresql://postgres:postgres@localhost:5544/cloak}"
export SOLANA_RPC_URL="http://127.0.0.1:8899"
export COMMITMENT_SYNC_RPC_URL="http://127.0.0.1:8899"
export SOLANA_WS_URL="ws://127.0.0.1:8900"
export CLOAK_PROGRAM_ID="zh1eLd6rSphLejbFfJEneUwzHRfMKxgzrgkfwA6qRkW"
export CLOAK_NETWORK=mainnet
export CLOUDWATCH_ENABLED=false

# The relay signs its own risk quotes here instead of calling the Range API.
export RANGE_ENABLED=true
export RANGE_MOCK_ENABLED=true
# Loopback fixture: swaps are not exercised by this stack.
export JUPITER_API_BASE_URL="http://127.0.0.1:18081/swap/v1"

# Provenance: the deployed binary is NOT the sealed release artifact, so the
# release relay's pin would reject it. Local-soak mode still verifies the ELF
# actually deployed here, pinned to its real hash - it is the documented
# two-artifact path, not a bypass. Requires a build with
# CLOAK_REHEARSAL_PROVENANCE=1 (see README step 2).
export CLOAK_LOCAL_SOAK_PROVENANCE=1
export CLOAK_LOCAL_SOAK_PROGRAM_ELF_PATH="${CLOAK_DEPLOYED_ELF:-$HERE/.local/deployed.so}"
export CLOAK_LOCAL_SOAK_PROGRAM_ELF_SHA256="d0f68613a08d7e0913aea67d95f04598bc070911a0e84fedd43cc6bfa18e6cf6"
export CLOAK_LOCAL_SOAK_PROGRAM_ELF_SIZE_BYTES="239032"
export CLOAK_EXPECTED_PROGRAMDATA_PAYLOAD_SHA256="d0f68613a08d7e0913aea67d95f04598bc070911a0e84fedd43cc6bfa18e6cf6"
export CLOAK_EXPECTED_PROGRAMDATA_PAYLOAD_SIZE_BYTES="239032"
export CLOAK_LOCAL_SOAK_UPGRADE_AUTHORITY_MODE="retained"
export CLOAK_LOCAL_SOAK_UPGRADE_AUTHORITY_ADDRESS="F6HWeX5i2KjYQag6wCtxzQXeGewv6vXZihZR3EWdRL7s"

# The ALT pinned in services/.env does not exist on mainnet and cannot survive a
# ledger reset; create-alt.mjs makes an equivalent one per ledger.
export RELAY_TX_ALT_ADDRESSES="$(cat "$HERE/alt.txt")"
export RELAY_TX_ALT_AUTHORITIES="$(solana-keygen pubkey "$HERE/.local/range-signer.json")"

# v3 moved withdraw authorisation out of the range signer into
# PoolAuthorityConfig, and requires the two keys to be DISTINCT. Both pools'
# authorizers are patched to this key by the account fixtures.
export WITHDRAW_AUTH_KEYPAIR="$(cat "$HERE/.local/withdraw-auth.json")"

# The demo runs Earn's real frontend in a browser, so relay calls are
# cross-origin. Fail-closed default is the production origins; the local demo
# origin is added explicitly rather than reaching for the "*" escape hatch.
export CORS_ORIGINS="${CLOAK_CORS_ORIGINS:-http://localhost:3005,http://127.0.0.1:3005}"
export RUST_LOG="${RUST_LOG:-info}"

exec ./target/debug/relay
