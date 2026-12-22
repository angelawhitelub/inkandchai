#!/bin/bash
# Saves the Cashfree keys as Worker secrets, without showing them.
#   bash scripts/set-cashfree-keys.sh [path to the APIKey.csv downloaded from Cashfree]
set -euo pipefail
cd "$(dirname "$0")/.."
CSV="${1:-$HOME/Downloads/APIKey.csv}"
[ -f "$CSV" ] || { echo "No file at $CSV"; exit 1; }
python3 -I - "$CSV" <<'PY' | npx wrangler secret bulk
import csv, json, sys
rows = [[c.strip() for c in r] for r in csv.reader(open(sys.argv[1], encoding='utf-8-sig')) if len(r) >= 2]
row = next((r for r in rows if r[1].startswith('cfsk_')), None)
if not row: sys.exit('The file has no Cashfree secret key (cfsk_...) in its second column.')
print(json.dumps({'CASHFREE_APP_ID': row[0], 'CASHFREE_SECRET_KEY': row[1]}))
PY
echo "Saved. The CSV is no longer needed: delete it and empty the Bin."
