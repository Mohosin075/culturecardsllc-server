#!/usr/bin/env bash
# Switches the API to Shippo and registers the tracking webhook.
# Run on the server from the API folder (the "Server setup - Shippo" workflow
# does this). Inputs come from the environment:
#   NEW_SHIPPO_API_TOKEN  shippo_live_… (or shippo_test_… to rehearse)
#   CONTACT_EMAIL         optional; written to SHIPPING_CONTACT_EMAIL. Needed
#                         when .env has neither SHIPPING_CONTACT_EMAIL nor
#                         EMAIL_FROM, because Shippo refuses senders without one.
#   ENV_FILE              optional, default .env (tests point it elsewhere)
#   PUBLIC_API            optional, default https://api.areisco.com
#   SKIP_RELOAD=1         optional, skip the pm2 reload (tests)
# Steps: back up .env; set SHIPPO_API_TOKEN; keep or create
# SHIPPO_WEBHOOK_TOKEN; remove earlier ARIES Shippo webhooks of the same mode;
# create a track_updated webhook; set SHIPPING_PROVIDER=shippo; reload.
# No token or secret is ever printed.
set -euo pipefail

ENV_FILE="${ENV_FILE:-.env}"
PUBLIC_API="${PUBLIC_API:-https://api.areisco.com}"
TOKEN="${NEW_SHIPPO_API_TOKEN:-}"

case "$TOKEN" in
  shippo_live_*) MODE=live ;;
  shippo_test_*) MODE=test ;;
  *) echo "NEW_SHIPPO_API_TOKEN is missing or is not a Shippo token. Nothing changed."; exit 1 ;;
esac
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE not found. Nothing changed."; exit 1; }

getvar() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | tr -d '"'"'"' \r' || true; }
setvar() {
  local k="$1" v="$2"
  grep -v "^$k=" "$ENV_FILE" > "$ENV_FILE.tmp" || true
  printf '%s=%s\n' "$k" "$v" >> "$ENV_FILE.tmp"
  cat "$ENV_FILE.tmp" > "$ENV_FILE"   # keeps the file's owner and permissions
  rm -f "$ENV_FILE.tmp"
}

if [ -n "${CONTACT_EMAIL:-}" ]; then
  case "$CONTACT_EMAIL" in *@*.*) ;; *) echo "CONTACT_EMAIL does not look like an email. Nothing changed."; exit 1 ;; esac
elif [ -z "$(getvar SHIPPING_CONTACT_EMAIL)" ] && [ -z "$(getvar EMAIL_FROM)" ]; then
  echo "No SHIPPING_CONTACT_EMAIL or EMAIL_FROM in $ENV_FILE; run again with a contact email. Nothing changed."
  exit 1
fi

# Check the token works before touching anything.
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: ShippoToken $TOKEN" \
  'https://api.goshippo.com/webhooks/')
[ "$code" = 200 ] || { echo "Shippo rejected the token (HTTP $code). Nothing changed."; exit 1; }

backup="$ENV_FILE.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV_FILE" "$backup"
echo "== backup saved: $backup"

hook_token="$(getvar SHIPPO_WEBHOOK_TOKEN)"
if [ -z "$hook_token" ]; then
  hook_token="$(openssl rand -hex 24)"
  echo "== new webhook token created"
else
  echo "== existing webhook token kept"
fi

# Replace earlier webhooks pointing at this API, then create the new one.
SHIPPO_TOKEN="$TOKEN" HOOK_URL="$PUBLIC_API/webhook/shippo" HOOK_TOKEN="$hook_token" \
IS_TEST=$([ "$MODE" = test ] && echo true || echo false) node - <<'JS'
const base = 'https://api.goshippo.com/webhooks/'
const headers = {
  Authorization: `ShippoToken ${process.env.SHIPPO_TOKEN}`,
  'Content-Type': 'application/json',
}
const url = `${process.env.HOOK_URL}?token=${process.env.HOOK_TOKEN}`
;(async () => {
  const list = await (await fetch(base, { headers })).json()
  for (const w of list.results || []) {
    if (String(w.url || '').startsWith(process.env.HOOK_URL)) {
      const r = await fetch(`${base}${w.object_id}/`, { method: 'DELETE', headers })
      console.log(`removed earlier webhook ${w.object_id} (HTTP ${r.status})`)
    }
  }
  const res = await fetch(base, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      url,
      event: 'track_updated',
      active: true,
      is_test: process.env.IS_TEST === 'true',
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body.object_id) {
    console.error(`Shippo did not create the webhook (HTTP ${res.status}).`)
    process.exit(1)
  }
  console.log(`created webhook ${body.object_id} (track_updated, is_test=${body.is_test})`)
})().catch((e) => {
  console.error('Webhook setup failed:', e.message)
  process.exit(1)
})
JS

setvar SHIPPO_API_TOKEN "$TOKEN"
setvar SHIPPO_WEBHOOK_TOKEN "$hook_token"
[ -n "${CONTACT_EMAIL:-}" ] && setvar SHIPPING_CONTACT_EMAIL "$CONTACT_EMAIL"
setvar SHIPPING_PROVIDER shippo
echo "== Shippo mode: $MODE"
echo "== shipping settings now present (names only):"
grep -oE '^(SHIPPING_[A-Z_]*|SHIPPO_[A-Z_]*|EMAIL_FROM)' "$ENV_FILE" | sort -u

if [ "${SKIP_RELOAD:-}" != 1 ]; then
  pm2 reload culturecards-api --update-env
  pm2 save
  sleep 5
  echo "== API health: $(curl -s -o /dev/null -w '%{http_code}' "$PUBLIC_API/api/v1/category/popular-categories" || echo unreachable)"
  # A wrong token gets 401; a right one with an empty body gets past the check.
  echo "== webhook rejects a wrong token: HTTP $(curl -s -o /dev/null -w '%{http_code}' -X POST "$PUBLIC_API/webhook/shippo?token=wrong" -d '{}')"
fi
