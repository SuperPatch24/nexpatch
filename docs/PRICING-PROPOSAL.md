# NexpatchOnline proposed launch pricing

These are suggested public list prices in USD, not active billing. Change them in one place, `api/src/lib/plans.js`, and mirror the same table in `public/index.html` (the `PLANS` constant). A test (`pricing-page.test.js`) fails if the two differ.

Anyone can start on the **Free plan**: up to 25 computers, Patching only, no time limit, no card. Paid plans are bought by card on the website or arranged after a quote (registration is by invitation; see `docs/ADMIN-CENTER-GUIDE.md`). A platform admin can switch registration to open, which brings back the **15-day free trial** for anyone.

## Model

Platform license (monthly or annual) + the services the company picks, in any combination (at least one):

- **Patching**: the per-device price below.
- **App packaging** and a **dedicated packaging engineer**: priced on request (contact us for a quote).
- **App Control**: $0.15 per device per month (not on Free).
- **Configuration backup**: $0.10 per device per month (proposed; not on Free, included in the trial). Nightly Intune backup, change alerts and one-click restore.

| Plan | Platform license | Per device / month | Computers | Custom app builds / month | App package requests / month | Annual license |
|---|---:|---:|---:|---:|---:|---:|
| Free | $0 | none | 1–25 | 0 | 0 | n/a |
| Starter | $49 | none | 26–100 | 2 | 2 | not offered (monthly only) |
| Pro | $49 | $0.75 | 101–300 | 10 | 10 | $499.80 / year |
| Pro Plus | $129 | $0.60 | 301–500 | 40 | 40 | $1,315.80 / year |
| Enterprise | quote | quote | over 500, or custom | custom | custom | quote |

- **Annual billing:** 15% off the platform license only. Per-device usage is billed monthly.
- **Free:** Patching only. No App Control, packaging, device agent, browser extensions, IT partner access or custom requests. Over 25 computers: 14 days' grace, then publishing pauses until a paid plan is chosen.
- **Limits:** custom app builds are packaging drafts started in the month; package requests are application requests submitted in the month. Both reset on the 1st (UTC).
- Note the step from Starter (flat $49 at 100 computers) to Pro (about $125 at 101 computers).

## What is and is not implemented

Implemented: the pricing page and estimator, the free trial, plan tiers recorded by platform admins, and monthly limits on custom builds and package requests.

Card checkout, invoices and the customer billing portal run through Stripe (see `docs/STRIPE-SETUP.md`). Not implemented: overage handling and automatic refunds. Check tax settings in Stripe before going live.

## Open choices to confirm

- Prices and limits above are starting proposals, not researched figures.
- Starter is read as "under 25 devices: flat monthly price, no annual option, no per-device usage". Change `TIERS.starter` if you meant something else.

Benchmark context: Patch My PC advertises a $3,500/year starting minimum for up to 1,000 devices, while Action1 advertises its first 200 endpoints free. Check current competitor pricing before launch.
