#!/usr/bin/env bash
# Creates the NexpatchOnline alert rules in Azure Monitor. Safe to run again (it updates what exists).
# Run in Azure Cloud Shell (Bash) or anywhere with the Azure CLI signed in:
#   bash infra/monitoring/setup-alerts.sh -g nexpatch-rg -f nexpatch-api-20022 -e you@example.com
# Options: -g resource group, -f Function App name, -e email for alerts, -a Application Insights name (found from the
# Function App when left out), -s subscription ID (default: current).
# Details: docs/MONITORING.md
set -euo pipefail
RG='' FUNC='' EMAIL='' AI='' SUB=''
while getopts 'g:f:e:a:s:' o; do case $o in g) RG=$OPTARG;; f) FUNC=$OPTARG;; e) EMAIL=$OPTARG;; a) AI=$OPTARG;; s) SUB=$OPTARG;; *) exit 2;; esac; done
[ -n "$RG" ] && [ -n "$FUNC" ] && [ -n "$EMAIL" ] || { echo "Usage: $0 -g <resource group> -f <function app> -e <email> [-a <app insights>] [-s <subscription>]"; exit 2; }
[ -n "$SUB" ] && az account set --subscription "$SUB"
az extension add --name scheduled-query --only-show-errors >/dev/null 2>&1 || true

FUNC_ID=$(az functionapp show -g "$RG" -n "$FUNC" --query id -o tsv)
if [ -z "$AI" ]; then
  CONN=$(az functionapp config appsettings list -g "$RG" -n "$FUNC" --query "[?name=='APPLICATIONINSIGHTS_CONNECTION_STRING'].value | [0]" -o tsv)
  APPID=$(printf '%s' "$CONN" | tr ';' '\n' | sed -n 's/^ApplicationId=//p')
  [ -n "$APPID" ] && AI=$(az resource list -g "$RG" --resource-type microsoft.insights/components --query "[?properties.AppId=='$APPID'].name | [0]" -o tsv)
  [ -n "$AI" ] || AI=$(az resource list -g "$RG" --resource-type microsoft.insights/components --query "[0].name" -o tsv)
fi
[ -n "$AI" ] || { echo "No Application Insights resource found in $RG. Pass it with -a."; exit 1; }
AI_ID=$(az resource show -g "$RG" -n "$AI" --resource-type microsoft.insights/components --query id -o tsv)
LOC=$(az resource show --ids "$AI_ID" --query location -o tsv)
echo "Function App: $FUNC  Application Insights: $AI ($LOC)"

AG=nexpatch-alerts
az monitor action-group create -g "$RG" -n "$AG" --short-name nexpatch --action email owner "$EMAIL" --only-show-errors -o none
AG_ID=$(az monitor action-group show -g "$RG" -n "$AG" --query id -o tsv)
echo "Action group $AG emails $EMAIL"

# Platform errors returned by the API (HTTP 5xx).
az monitor metrics alert create -g "$RG" -n "NexpatchOnline API errors" --scopes "$FUNC_ID" \
  --condition "total Http5xx > 10" --window-size 15m --evaluation-frequency 5m --severity 2 \
  --description "More than 10 server errors in 15 minutes." --action "$AG_ID" --only-show-errors -o none

log_alert () {  # name severity window frequency operator threshold description query
  az monitor scheduled-query create -g "$RG" -n "$1" --scopes "$AI_ID" --location "$LOC" --severity "$2" \
    --window-size "$3" --evaluation-frequency "$4" --condition "count 'Q1' $5 $6" --condition-query Q1="$8" \
    --description "$7" --action-groups "$AG_ID" --auto-mitigate true --only-show-errors -o none
  echo "Alert: $1"
}
log_alert "NexpatchOnline health check failed" 1 30m 15m '>' 0 \
  'A health check reports a failure (backups, agent reports, billing, storage). The message says which.' \
  'traces | where message startswith "NXHEALTH FAIL"'
log_alert "NexpatchOnline health check warning" 3 1h 30m '>' 1 \
  'A health check has reported a warning twice or more in an hour (publishing, packaging, billing).' \
  'traces | where message startswith "NXHEALTH WARN"'
log_alert "NexpatchOnline health checks stopped" 1 1h 30m '<' 1 \
  'The healthWatch timer has not run for an hour: the Function App may be stopped or failing to start.' \
  'traces | where message startswith "NXHEALTH RUN"'
log_alert "NexpatchOnline function exceptions" 2 15m 5m '>' 10 \
  'More than 10 unhandled exceptions in the Function App in 15 minutes.' \
  'exceptions'
log_alert "NexpatchOnline Stripe webhook failures" 2 1h 15m '>' 2 \
  'Stripe webhook events are failing. Stripe retries them, but subscriptions may be out of date.' \
  'traces | where message has "Stripe webhook failed"'
echo "Done. Check them in the Azure portal: Monitor > Alerts > Alert rules."
