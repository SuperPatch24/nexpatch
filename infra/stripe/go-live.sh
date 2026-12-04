#!/usr/bin/env bash
# Switch NexpatchOnline from Stripe test mode to live payments. Run in Azure Cloud Shell (bash):
#
#   bash infra/stripe/go-live.sh            # switch to live
#   bash infra/stripe/go-live.sh --rollback # put the test-mode settings back
#
# What it does, after you paste the live secret key (hidden, never printed or saved in the repo):
#   1. Checks the Stripe account can take live payments.
#   2. Creates the live webhook (same address and events as test) and captures its signing secret.
#   3. Turns on the live customer portal: update card, invoices, cancel at period end; no self-service plan switch.
#   4. Saves the current test settings to ~/.nexpatch-stripe-test.env (only you can read it) for --rollback.
#   5. Gives the Function App the live key and webhook secret.
#   6. Turns off the test-mode webhook so test events stop arriving.
# Requires: az (signed in), curl, jq. Nothing is changed until you type "yes".
set -euo pipefail

RG="${RG:-nexpatch-rg}"
APP="${APP:-nexpatch-api-20022}"
SITE="${SITE:-https://nexpatchonline.com}"
HOOK_URL="https://${APP}.azurewebsites.net/api/stripe/webhook"
API_VERSION="2024-06-20"   # same as STRIPE_API_VERSION in api/src/lib/billing.js
EVENTS=(checkout.session.completed customer.subscription.created customer.subscription.updated customer.subscription.deleted
        invoice.paid invoice.payment_failed invoice.finalized invoice.voided invoice.marked_uncollectible)
BACKUP="$HOME/.nexpatch-stripe-test.env"

say()  { printf '%s\n' "$*"; }
die()  { printf 'Stopped: %s\n' "$*" >&2; exit 1; }
# stripe KEY METHOD PATH [curl -d args...]: prints the JSON; fails with Stripe's message, never the key.
stripe() {
  local key="$1" method="$2" path="$3"; shift 3
  local out code
  out=$(curl -sS -X "$method" "https://api.stripe.com/v1$path" -u "$key:" -H "Stripe-Version: $API_VERSION" -w '\n%{http_code}' "$@") || die "could not reach Stripe"
  code=${out##*$'\n'}; out=${out%$'\n'*}
  [[ "$code" =~ ^2 ]] || die "Stripe said: $(jq -r '.error.message // "error"' <<<"$out")"
  printf '%s' "$out"
}
setting() { az functionapp config appsettings list -g "$RG" -n "$APP" --query "[?name=='$1'].value | [0]" -o tsv 2>/dev/null; }

command -v jq >/dev/null || die "jq is missing"
az account show >/dev/null 2>&1 || die "sign in with az login first"

if [[ "${1:-}" == "--rollback" ]]; then
  [[ -f "$BACKUP" ]] || die "no backup at $BACKUP"
  # shellcheck disable=SC1090
  source "$BACKUP"
  read -rp "Put the TEST Stripe settings back on $APP? Type yes: " ok; [[ "$ok" == "yes" ]] || die "nothing changed"
  az functionapp config appsettings set -g "$RG" -n "$APP" --settings "STRIPE_SECRET_KEY=$TEST_SK" "STRIPE_WEBHOOK_SECRET=$TEST_WH" "STRIPE_PORTAL_CONFIG=" --output none
  say "Done: test mode is back. Re-enable the test webhook in the Stripe Dashboard (test mode) if you turned it off."
  exit 0
fi

read -rsp "Paste the LIVE Stripe secret key (sk_live_... or rk_live_...): " SK; echo
[[ "$SK" =~ ^(sk|rk)_live_ ]] || die "that isn't a live secret key (it should start sk_live_ or rk_live_)"

acct=$(stripe "$SK" GET /account)
name=$(jq -r '.settings.dashboard.display_name // .business_profile.name // .id' <<<"$acct")
[[ "$(jq -r '.charges_enabled' <<<"$acct")" == "true" ]] || die "Stripe hasn't enabled live payments for \"$name\" yet. Finish activation in the Stripe Dashboard, then run this again."
say "Stripe account: $name (live payments enabled; payouts $( [[ $(jq -r '.payouts_enabled' <<<"$acct") == true ]] && echo enabled || echo 'NOT enabled yet: add or verify the bank account' ))"

existing=$(stripe "$SK" GET "/webhook_endpoints?limit=100" | jq -r --arg u "$HOOK_URL" '[.data[] | select(.url == $u) | .id] | join(" ")')
portal=$(stripe "$SK" GET "/billing_portal/configurations?is_default=true&limit=1" | jq -r '.data[0].id // empty')

say ""
say "About to:"
say "  - $( [[ -n "$existing" ]] && echo "replace the live webhook already at $HOOK_URL (its secret can't be read back)" || echo "create the live webhook at $HOOK_URL" )"
say "  - $( [[ -n "$portal" ]] && echo "update" || echo "create" ) the live customer portal settings"
say "  - switch $APP to the live key (test settings saved to $BACKUP)"
say "  - turn off the test-mode webhook for the same address"
read -rp "Go ahead? Type yes: " ok; [[ "$ok" == "yes" ]] || die "nothing changed"

# 2. Live webhook
for id in $existing; do stripe "$SK" DELETE "/webhook_endpoints/$id" >/dev/null; done
args=(-d "url=$HOOK_URL" -d "api_version=$API_VERSION" -d "description=NexpatchOnline API")
for e in "${EVENTS[@]}"; do args+=(-d "enabled_events[]=$e"); done
hook=$(stripe "$SK" POST /webhook_endpoints "${args[@]}")
WH=$(jq -r '.secret' <<<"$hook"); [[ "$WH" == whsec_* ]] || die "Stripe didn't return a webhook signing secret"
say "Live webhook ready: $(jq -r '.id' <<<"$hook")"

# 3. Customer portal
pargs=(-d "features[payment_method_update][enabled]=true" -d "features[invoice_history][enabled]=true"
       -d "features[subscription_cancel][enabled]=true" -d "features[subscription_cancel][mode]=at_period_end"
       -d "features[subscription_update][enabled]=false"
       -d "features[customer_update][enabled]=true" -d "features[customer_update][allowed_updates][]=email"
       -d "features[customer_update][allowed_updates][]=address" -d "features[customer_update][allowed_updates][]=tax_id"
       -d "business_profile[privacy_policy_url]=$SITE/legal/privacy.html" -d "business_profile[terms_of_service_url]=$SITE/legal/terms.html"
       -d "default_return_url=$SITE/#organization")
# A portal configuration made through the API isn't the account default, so its ID goes to STRIPE_PORTAL_CONFIG,
# which the API passes when it opens the portal.
if [[ -n "$portal" ]]; then stripe "$SK" POST "/billing_portal/configurations/$portal" "${pargs[@]}" >/dev/null; PORTAL_ID=""
else PORTAL_ID=$(stripe "$SK" POST /billing_portal/configurations "${pargs[@]}" | jq -r '.id'); fi
say "Live customer portal set."

# 4. Back up the test settings
TEST_SK=$(setting STRIPE_SECRET_KEY); TEST_WH=$(setting STRIPE_WEBHOOK_SECRET)
if [[ "$TEST_SK" == *_test_* ]]; then
  umask 077; printf 'TEST_SK=%q\nTEST_WH=%q\n' "$TEST_SK" "$TEST_WH" > "$BACKUP"
  say "Test settings saved to $BACKUP"
fi

# 5. Live settings on the Function App
az functionapp config appsettings set -g "$RG" -n "$APP" \
  --settings "STRIPE_SECRET_KEY=$SK" "STRIPE_WEBHOOK_SECRET=$WH" "PUBLIC_APP_URL=$SITE" "STRIPE_PORTAL_CONFIG=$PORTAL_ID" --output none
say "Function App switched to live payments (it restarts by itself)."

# 6. Turn off the test webhook
if [[ "$TEST_SK" == *_test_* ]]; then
  for id in $(stripe "$TEST_SK" GET "/webhook_endpoints?limit=100" | jq -r --arg u "$HOOK_URL" '.data[] | select(.url == $u and .status == "enabled") | .id'); do
    stripe "$TEST_SK" POST "/webhook_endpoints/$id" -d "disabled=true" >/dev/null && say "Test webhook $id turned off."
  done
fi
unset SK WH TEST_SK TEST_WH

say ""
say "Done. Now check it with a real card:"
say "  1. Admin Center -> Billing shows Stripe mode: live."
say "  2. Sign in as a company admin -> Organization -> Change plan -> Pay by card, cheapest plan, your own card."
say "  3. The plan shows active within a minute. Stripe Dashboard -> Webhooks shows the events delivered (200)."
say "  4. Refund the payment and cancel the subscription in the Stripe Dashboard."
say "Undo with: bash infra/stripe/go-live.sh --rollback"
