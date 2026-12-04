#!/bin/bash
# Pull every order's BOOK LINES (date, status, slug, title, author, qty) for the
# breakout model; no names, phones, emails or addresses are written.
#   tools/breakout/pull_orders.sh /path/to/orders.jsonl
#   node tools/breakout/train.js /path/to/orders.jsonl
# The admin key is read from the Keychain item "inkandchai-admin".
set -euo pipefail
OUT="${1:?usage: pull_orders.sh <out.jsonl>}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
: > "$OUT"; chmod 600 "$OUT"
K="$(security find-generic-password -s inkandchai-admin -w)"
p=1
while :; do
  curl -sf -H "X-Admin-Key: $K" "https://inkandchai.in/.netlify/functions/get-orders?page=$p&limit=1000" -o "$TMP/raw.json"
  n=$(python3 - "$TMP/raw.json" "$OUT" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); rows = d.get('orders') or d.get('data') or []
with open(sys.argv[2], 'a') as out:
    for o in rows:
        items = []
        for it in (o.get('cart_items') or []):
            if not isinstance(it, dict): continue
            q = it.get('quantity') or it.get('qty') or 1
            items.append({'slug': str(it.get('slug') or it.get('handle') or '').lower(), 't': str(it.get('title') or it.get('name') or '')[:160],
                          'a': str(it.get('author') or '')[:80], 'q': int(q) if str(q).isdigit() else 1})
        rid = str(o.get('razorpay_order_id') or '')
        out.write(json.dumps({'at': o.get('created_at'), 'st': o.get('status'), 'rep': str(o.get('source') or '').lower() == 'replacement' or rid.startswith(('REPL', 'CLONE')), 'items': items}) + '\n')
print(len(rows))
PY
)
  rm -f "$TMP/raw.json"
  [ "$n" -lt 1000 ] && break
  p=$((p+1)); [ $p -gt 200 ] && break
done
unset K
echo "$(wc -l < "$OUT") orders -> $OUT"
