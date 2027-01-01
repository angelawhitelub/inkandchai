#!/bin/bash
# Saves the GitHub token that lets the website start the nightly packing list.
#   bash scripts/set-packing-token.sh
# The token is never shown. It is tried with a dry run first, which sends and deploys
# nothing, and saved as the Worker secret PACKING_RUN_GITHUB_TOKEN only if GitHub takes it.
set -euo pipefail
cd "$(dirname "$0")/.."
cat <<'TXT'

1. Open this page, signed in to GitHub as angelawhitelub:
   https://github.com/settings/personal-access-tokens/new?name=Packing+list+start&description=Lets+the+website+start+the+nightly+packing+list&target_name=angelawhitelub&expires_in=366&actions=write
2. Under "Repository access" choose "Only select repositories", then inkandchai-daily-packing.
3. Under "Permissions" check that Actions says "Read and write". Leave everything else.
4. Click "Generate token" and copy it.

TXT
read -rsp "Paste the token here (it stays hidden) and press Enter: " TOKEN; echo
TOKEN="${TOKEN//[[:space:]]/}"
case "$TOKEN" in github_pat_*) ;; *) echo "That is not the token: it starts with github_pat_. Nothing was saved."; exit 1 ;; esac
# Through stdin, so the token never shows up in the list of running programs.
CODE=$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS -K - -o /dev/null -w '%{http_code}' --max-time 30 \
  -X POST -H 'Accept: application/vnd.github+json' -d '{"ref":"main","inputs":{"mode":"dry run"}}' \
  https://api.github.com/repos/angelawhitelub/inkandchai-daily-packing/actions/workflows/daily.yml/dispatches) || CODE="no answer"
case "$CODE" in
  20?) echo "GitHub accepted the token (a dry run has started; it sends nothing). Saving it..." ;;
  401) echo "GitHub does not know this token. Copy the whole token and try again. Nothing was saved."; exit 1 ;;
  403) echo "This token may not start the run: set Actions to \"Read and write\". Nothing was saved."; exit 1 ;;
  404) echo "This token cannot see the repository: choose inkandchai-daily-packing in step 2. Nothing was saved."; exit 1 ;;
  *) echo "GitHub answered: $CODE. Nothing was saved; try again in a few minutes."; exit 1 ;;
esac
printf '%s' "$TOKEN" | npx wrangler secret put PACKING_RUN_GITHUB_TOKEN
echo "Done. The website now starts the packing list at 9:37 PM every day."
