# Monitoring and alerts

## Health checks

The `healthWatch` timer (`api/src/functions/health.js`, checks in `api/src/lib/health.js`) runs every 15 minutes:

| Check | Public name | Warn | Fail |
| --- | --- | --- | --- |
| `api` | Portal and API | | Storage can't be read |
| `publishing` | Publishing to Intune | Half or more of 3+ publishes in 3 h failed, or a publish running over 2 h | |
| `packaging` | App packaging | A job queued over 1 h, or a retry needed in the last day | |
| `agent` | Device agent reports | An organization whose agents reported in the last 7 days had no report in 6 h. With fewer than 3 such organizations, or when most still report, the public page stays Operational (devices may simply be off). Half or more quiet: Degraded | At least 3 such organizations and none reported in 6 h |
| `backups` | (internal) | No complete backup yet | Last complete backup older than 30 h |
| `billing` | (internal) | 1-5 Stripe webhook failures in a day | More than 5 |

Each run logs `NXHEALTH RUN api=ok publishing=ok ...`, plus `NXHEALTH WARN <check>: <reason>` or
`NXHEALTH FAIL <check>: <reason>`. Results are saved in the `HealthChecks` table.

- **Service status in the portal** (Organization → Service status, signed-in users only): built per company from its
  own data (Intune connection and last sync, its publishes and packaging jobs, its device agents) plus the platform
  checks and the notice. Data from `GET /api/org/status`. `/status/` now only redirects there; `GET /api/status`
  needs sign-in.
- **Admin Center → Status**: every check with its reason, **Run checks now**, and the status notice.

## Alerts

Run once (Azure Cloud Shell, Bash):

```bash
bash infra/monitoring/setup-alerts.sh -g nexpatch-rg -f nexpatch-api-20022 -e you@example.com
```

It creates an action group `nexpatch-alerts` that emails you, and these rules (run it again to update them):

| Alert | Fires when | Severity |
| --- | --- | --- |
| API errors | More than 10 HTTP 5xx in 15 minutes | 2 |
| Health check failed | Any `NXHEALTH FAIL` in 30 minutes | 1 |
| Health check warning | Two or more `NXHEALTH WARN` in an hour | 3 |
| Health checks stopped | No `NXHEALTH RUN` for an hour (the app is down or not starting) | 1 |
| Function exceptions | More than 10 exceptions in 15 minutes | 2 |
| Stripe webhook failures | More than 2 in an hour | 2 |

Log alerts are scheduled queries on the Function App's Application Insights (found automatically from
`APPLICATIONINSIGHTS_CONNECTION_STRING`, or pass `-a <name>`). Alerts close by themselves when the condition clears.

To add someone else, edit the action group in the Azure portal (Monitor → Alerts → Action groups), or add an SMS or
mobile-app notification there.

## When an alert fires

1. Open Admin Center → Status for the reason, then Application Insights → Transaction search for `NXHEALTH`.
2. If customers are affected, set a status notice (Degraded or Outage) so every company's Service status page says so.
3. Clear the notice when it's fixed.
