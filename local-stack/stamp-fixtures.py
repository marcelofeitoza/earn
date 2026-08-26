"""Copy the account fixtures, re-stamping the withdraw authorizer.

`PoolAuthorityConfig` embeds a pubkey, and v3 requires that key to be distinct
from the range signer. The authorizer is generated per machine (it authorises
nothing beyond a throwaway ledger), so the committed fixtures are templates and
this stamps the local key into them.
"""

import base64
import json
import pathlib
import sys

import base58

src, dst, authorizer = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
key = base58.b58decode(authorizer)
assert len(key) == 32, "withdraw authorizer must be 32 bytes"

for path in sorted(src.glob("*.json")):
    account = json.loads(path.read_text())
    if not isinstance(account, dict) or "pubkey" not in account:
        sys.exit(f"{path.name} is not a validator account fixture")
    if path.name.startswith("authcfg-"):
        # PoolAuthorityConfig: [version:1][bump:1][withdraw_authorizer:32]
        raw = bytearray(base64.b64decode(account["account"]["data"][0]))
        assert len(raw) == 34, f"{path.name}: unexpected size {len(raw)}"
        raw[2:34] = key
        account["account"]["data"][0] = base64.b64encode(bytes(raw)).decode()
    (dst / path.name).write_text(json.dumps(account))

print(f"    account fixtures stamped with withdraw authorizer {authorizer}")
