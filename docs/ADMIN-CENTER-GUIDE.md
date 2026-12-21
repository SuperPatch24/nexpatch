> **Illustrated guide:** the full platform admin guide, with numbered screenshots and the Azure setup checklist, is at https://nexpatchonline.com/docs/platform-admin/ (also linked from Admin documentation in the Admin Center).

# NexpatchOnline Admin Center guide

This is internal documentation for NexpatchOnline website operators. It is separate from the customer-facing Client IT Administrator documentation.

## Access and roles

The Admin Center is hosted at `/admin/` and uses the platform administrator allowlists:

- `PLATFORM_ADMINS`: Super Admin
- `PLATFORM_CATALOG_MANAGERS`: Catalog Manager
- `PLATFORM_SUPPORT_ADMINS`: Support Admin

Super Admins manage the entire platform. Catalog Managers manage shared catalog entries. Support Admins review client requests and platform reports. Keep these allowlists limited to named operator accounts.

## Dashboard and Company health

**Dashboard.** Organizations are listed by name (Microsoft's directory name, else the registration company, else the sign-in domain), with the domain and tenant ID underneath. A yellow box lists every subscription, free trial or free Starter year that ends within 7 days, with a live countdown. It disappears when the company renews (the end date moves) or the plan is ended. Card subscriptions that renew by themselves aren't listed; ones whose renewal was cancelled are, marked "renewal cancelled".

**Company health** (Admin Center → Company health) shows one row per company, problems first:

- Intune sync (including the last sync error), publishing results, packaging jobs, device agents (how many reported in 24 hours) and app install results (installed, failed, pending, and the apps that fail most).
- Permissions per service: which Microsoft Graph permissions each service in use is missing. Choose **Check permissions** to ask Microsoft for every company not checked in 12 hours, or **Check permissions now** inside a company's details for one company. Results are saved, so the page loads without calling Microsoft.
- App Control event reading, Configuration backup (last backup, failures, alert errors), known exploited and critical flaws in installed apps, the plan and when it ends, and the last sign-in.

Search by name, domain or tenant ID, or filter to problems, missing permissions or subscriptions ending within 7 days.

Customers see the same countdown in their portal banner during the last 7 days of a paid subscription, free trial or free Starter year.

## Adding apps to the catalog

Open **Catalog** and use **Find and add an app**. Type the app name; NexpatchOnline searches WinGet and the Microsoft Store and verifies every match (the ID exists, the manifest matches, the publisher is present, the installer or Store page is reachable). Only verified matches can be added, and the server verifies again when you add. You can also add, edit or remove entries by hand, and **Remove unverified Store apps** clears any old unverified Store entries.

WinGet name search needs a read-only `GITHUB_TOKEN` app setting (GitHub only allows code search when signed in). Store search works without it. Nothing is added from memory or guessed: every ID comes from a manifest fetched at that moment.

## Notifications, documentation and email

- **Customer notifications:** only platform administrators see the Notifications page in the portal (outage, degraded-service and maintenance notices by email, portal banner or a downloadable Windows toast script). It sends to the organization the platform admin is working in. Company admins and users only see active notices as a banner.
- **Guides:** on the Admin documentation tab, use **Add or edit a guide** to write guides for platform admins or for customers. Customer guides appear in the portal's Documentation page.
- **Communications Center:** templates, audiences, CC/BCC, reply-to, scheduling, preview and email branding.

## Platform reports

The Reports & exports tab includes:

- Total and enabled shared catalog entries.
- WinGet and Microsoft Store catalog counts.
- Verified Store entries and candidates awaiting verification.
- Failed Nexpatch update jobs and failed deployment jobs.
- Intune device install failures imported by connected client administrators.
- Apps found in tenant inventories but not in the shared catalog.
- Organization, request and request-status counts.

### Metric definitions

- **Total catalog entries** includes disabled rows and unverified Store candidates; **apps available to deploy** includes only enabled entries with a usable WinGet ID or a verified Store Product ID.\n- **Update failures**: failed Nexpatch publish jobs whose request was classified as update-only.
- **Deployment failures**: failed Nexpatch publish jobs not classified as update-only.
- **Intune install failures**: device-level failures from the most recently imported Intune install-status report per app and tenant.
- **Catalog gaps**: unique discovered app names that do not match a shared catalog name or installed-app alias. Review suggestions before adding them.

The Excel workbook contains Summary, Catalog, Client requests, Organizations, Publishing jobs, Install results and Catalog gaps worksheets. The Admin Center also renders graphical bar reports.

## Client application requests

Review installer uploads and vendor links in Client requests. Never execute uploaded files. Use an approved malware scanning and package validation process. Record scan status and admin notes, and move requests through review, packaging, testing, approval and publication.

## Website and email settings

Website settings edit supported public text fields; they are not an unrestricted source-code editor. Brevo credentials must remain in Azure Function App settings or Key Vault. Never put secrets in browser code, page content or this guide.

## Operational safety

Catalog edits are shared with every connected client organization. Verify package identifiers, publishers, Store region availability and update behavior before enabling deployment. Do not automatically add catalog-gap suggestions without review.

## Manual apps
The **Manual apps** tab lists business apps that aren't in the verified sources and have to be packaged by hand.
A daily job (04:10 UTC, `manualAppsRefresh`) adds a starter list of about 70 business apps, adds apps found on
customers' devices that match nothing in the catalog (with organization and device counts), and checks each app
about weekly: vendor site reachable, newest version (GitHub releases, a feed, or a vendor page plus a pattern), and
whether it has appeared in the verified sources. Edit, Package it, Ignore, Add an app and Refresh now are on the tab.
Nothing is downloaded or published by the job. Table: `ManualApps`.

## Vendors and version checks

- **Browse a vendor:** in Catalog, type a vendor such as Microsoft or Oracle to list every package that vendor has on WinGet. Add apps one at a time, or add the shown apps (up to 25 at once). Each is verified when added; ones that fail are skipped. Check a vendor's license terms before offering an app to customers.
- **Version checks:** every catalog app is checked against its vendor source about once a day. Choose the source per app in the catalog form: automatic (WinGet or Microsoft Store), GitHub releases (`owner/name`), or any public RSS/Atom feed (optionally with a pattern that picks the version out of the newest entry's title). **Check versions now** runs a batch immediately, and **New versions detected** lists what changed in the last 45 days.
- Detection only records versions. Nothing is downloaded, packaged or published automatically: WinGet apps are built at publish time from the latest version, so customers with auto-publish on get the new version at their next run.

## Configuration backup (add-on)

- Nightly snapshots of each company's Intune configuration (profiles, settings catalog and endpoint security, compliance, administrative templates, PowerShell scripts, remediations, feature update profiles, app protection, assignment filters, apps and their assignments), stored gzip JSON in the `configbackup` blob container and kept 90 days (`CONFIG_BACKUP_RETENTION_DAYS`). The change history is kept a year.
- Who gets it: trials, companies whose plan includes the **Configuration backup** service, or companies you switch on under **Company access → Config backup**. Never the Free plan.
- A timer runs every 20 minutes and backs up the companies that haven't been backed up for 22 hours, so each company runs about once a day.
- Changes are emailed to the company's owners and admins, the members of up to 5 Entra groups they pick (nested groups included, people without a mailbox skipped, at most 100 recipients), and any extra addresses, when email sending is configured. **Send a test alert** checks who would get it. "Who changed it" comes from the Intune audit log, when it has an entry.
- Restore puts an item back (PATCH/PUT), creates a deleted one again, or makes a copy, with its assignments (assignments to deleted groups are skipped). Apps whose installer lives in Intune (Win32, line-of-business) can't be created again from a backup; their assignments can be restored.
- Needs the Configuration backup permission set (`CLIENT_ID_CONFIGBACKUP`; see docs/PERMISSION-SETS.md).

## Starter free for 1 year (website offer)

Anyone can register from the website on **Starter, free for 1 year**: up to 50 computers, Patching only, no card and no approval. You get an email (when email is set up) and the organization shows as Starter with the note "Starter free for 1 year". Over 50 computers they get 14 days, then publishing pauses. From 30 days before the year ends they see a banner and can **Ask for more time or a plan**; when the year ends, publishing and inventory sync pause like an ended trial. Set their paid plan (or extend) in Platform → Organizations. Turn the offer off with `STARTER_OFFER=off` on the Function App.

## Invitations and registration

**Current setup (card payments off):** new companies request a 15-day free trial on the website (Contact form → "Free trial"). In Platform → Enquiries, **Approve 15-day trial** creates a single-use trial invitation for their email domain and shows the link to send them (it's emailed too once email sending is set up). When a trial ends, the company clicks **Ask for more time or a plan**; the request shows in Platform → Organizations, where you **Extend trial** or **Set paid plan** (you invoice them). Card payments stay off until the Function App has `CARD_PAYMENTS=on` (and live Stripe keys). The Free plan is only by invitation unless `FREE_SELF_SERVE=on`.


- **Invitations** tab: choose **Invitation only** (default) or **Open**. In invitation-only mode anyone can still start on the **Free plan** (up to 25 computers, Patching only); paid plans need a card payment on the website or an invitation.
- **Invite a company**: company, contact email, and what they get (trial with N days, a quoted paid plan, or Free). The link (`https://nexpatchonline.com/#register=REG-…`) is shown once and emailed when email is configured. It works once, expires (default 14 days, at most 60), and by default only for the invited email domain. **New link** replaces it; **Cancel** stops it.
- **Card payments on the website** (Stripe Checkout without an account) create a "Card payment" invitation automatically when Stripe confirms the payment. The buyer sees the link on the confirmation screen and by email; the subscription is linked to their organization when they register.
- Free plan rules: no App Control, packaging, device agent, browser extensions, IT partner access or custom requests. Over 25 computers starts a 14-day grace period, then publishing pauses until they choose a paid plan.

## Plans and the free trial

- New organizations get a **15-day free trial** (no card) with Pro limits, starting when an admin connects the organization. The public site's "Try it free" buttons remember which plan the visitor looked at; you see it under Organizations ("interested in …").
- To put an organization on a paid plan, choose **Set paid plan…** in the Organizations table: pick Starter, Pro, Pro Plus or Enterprise, monthly or annual platform license, and the services (Patching, App packaging, App Control; at least one). This records the plan, sets the monthly limits and switches the matching features on or off; it does not bill anyone. Change single features later under Company access.
- Limits per month: custom app builds and app package requests (see `docs/PRICING-PROPOSAL.md`). When a limit is reached the customer sees a message to contact you. Customers see their plan, limits and usage under Company profile.
- Existing trials keep the end date they were given; only new trials and "Restart trial" use 15 days.
