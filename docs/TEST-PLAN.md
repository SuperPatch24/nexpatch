# Real-tenant test plan

Run this once on a **clean test tenant** before selling, and again after big changes. Most features have been
tested with simulated Intune and Graph answers; this plan checks them against the real thing.

**What you need**
- A test Microsoft 365 tenant with Intune (Business Premium or E3 trial), and a Global Administrator account in it.
- Two or more Windows 11 test devices enrolled in Intune (a VM is fine), at least one in a **Pilot** group.
- A second admin account in the tenant (for the shared settings and invitation tests).
- Stripe in **test mode** (card `4242 4242 4242 4242`, any future date, any CVC).
- The latest `main` deployed (website and Function App).

For each step: do it, compare with **Expect**, and tick it. When something doesn't match, note the step number, what
you saw, the time, and a screenshot, and send it to me.

Notation: **Portal** = nexpatchonline.com signed in; **Intune** = intune.microsoft.com.

---

## 1. Sign-up and connection

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 1.1 | Open nexpatchonline.com in a private window. Open `/does-not-exist`. | "This page doesn't exist" with links home, sign in, documentation. | ☐ |
| 1.2 | Open `/status/` signed out. | Redirects to sign-in; after signing in, Organization → Service status shows your organization's status. | ☐ |
| 1.3 | Start a free trial and sign in with the Global Administrator. | Terms/DPA box appears once; after accepting, the Connect page. | ☐ |
| 1.4 | Approve the permissions (admin consent). | Back in the portal: "Your organization is connected", inventory sync starts. | ☐ |
| 1.5 | Overview. | **Get started** guide: Connect and Sync ticked, the rest not. | ☐ |
| 1.6 | Click **Sync** again on Connect. | "Synced N app versions from Intune". Catalog shows device counts. | ☐ |

## 2. Shared settings (two admins)

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 2.1 | Users and access → invite the second admin as **Admin**. | Invitation listed; the email arrives (if email is on). | ☐ |
| 2.2 | Second admin signs in (another browser). | Same catalog, rings and settings as the first admin. | ☐ |
| 2.3 | Admin A turns on auto-publish for Chrome; admin B for Zoom (at about the same time). | After switching tabs back, both admins see both switches on. | ☐ |
| 2.4 | Admin B changes a ring's group in Settings. | Admin A sees it after switching back to the tab. | ☐ |
| 2.5 | Invite 51 addresses quickly (script or repeat). | The 51st in an hour is refused: "Too many invitations. Try again in N minutes." | ☐ |

## 3. Publishing apps

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 3.1 | Catalog → 7-Zip → Publish → one assignment: Pilot group, Required (update). | Job runs; Deployments shows it; Intune has the Win32 app with the group. | ☐ |
| 3.2 | Wait for the pilot device to install (or sync it). | Intune: Installed. Portal install results update within a few hours. | ☐ |
| 3.3 | Publish another app with **two** assignments: Required for Pilot, Available for All users. | Intune shows both assignments with the right intents. | ☐ |
| 3.4 | Available with a start time. | Intune shows the availability time (UTC). | ☐ |
| 3.5 | Turn on auto-publish for an app with an older version installed. | The next version check publishes it to the first ring. | ☐ |
| 3.6 | Vulnerabilities → **Fix** on one app. | One-click dialog; publishes the fixed version to the chosen group. | ☐ |
| 3.7 | Company Portal on a device: install an Available app. | Installs (no "winget not found" error). | ☐ |

## 4. Browser extensions

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 4.1 | Apps → Browser extensions → Deploy: Chrome + Edge, a store link each, **Install it for everyone**, Pilot group. | Intune app "Browser extension: …" with install/uninstall .cmd/.ps1. | ☐ |
| 4.2 | On the pilot device: `edge://policy` and `chrome://policy`. | ExtensionInstallForcelist and Allowlist contain the IDs; the extension is installed. | ☐ |
| 4.3 | Edit → switch to **Allow users to install it**. | New revision; force entry removed, allow entry stays. | ☐ |
| 4.4 | Remove from devices, then Delete. | Entries gone from both browsers; Intune app deleted. | ☐ |

## 5. Device agent

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 5.1 | Device agent → Publish to Intune (Pilot group). | Intune app NexpatchOnline Agent; **Install status in Intune** panel appears. | ☐ |
| 5.2 | Wait for the install (sync the device). | Panel: Installed. Devices tab: the device reports within an hour. | ☐ |
| 5.3 | Open the device in the portal. | Health, apps and the agent log lines are shown. | ☐ |
| 5.4 | On the device, as a standard user: open `C:\ProgramData\NexpatchOnline\Agent\logs`. | Readable without admin rights. | ☐ |
| 5.5 | Overview. | Get started: Deploy the device agent ticked. | ☐ |

## 6. App Control

Do these on a pilot device only. Start in **Audit** mode.

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 6.1 | Base policy → Add → Audit mode, assign to Pilot, deploy. | Policy in Intune; an "NexpatchOnline Agent allow (…)" supplemental policy is created with it. | ☐ |
| 6.2 | Base policy tab → NexpatchOnline agent panel. | Base policy shows **Allowed**. | ☐ |
| 6.3 | Activity → event source: Device agent → Save. On the device, run an unsigned test exe. | Within about an hour, the app appears on Activity as Audited. | ☐ |
| 6.4 | **Allow publisher** (or Allow file) → dialog → Create and deploy to Intune. | New supplemental policy in Intune with that rule, assigned like the base policy. | ☐ |
| 6.5 | Supplemental policy → Add → Merge into the policy from 6.4. | Same policy updated, version raised, size under 799 KB. | ☐ |
| 6.6 | Base policy → Edit (a policy made before wizard settings were saved, or one made in Intune). | Wizard opens "as it is in Intune"; deploying keeps its rules. | ☐ |
| 6.7 | Switch the base policy to **Enforce**. Republish the agent. | Agent installs and keeps reporting (not blocked). Install status shows no 0x800711C7. | ☐ |
| 6.8 | Run a blocked app on the device. | Blocked; shows on Activity as Blocked. | ☐ |
| 6.9 | Reports → App Control → Download Excel. | Opens in Excel with a header row and filters. | ☐ |

## 7. Reports

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 7.1 | App reports → Download all reports (Excel). | One workbook, a sheet per report with data; numbers are numbers. | ☐ |
| 7.2 | Each report's **Download Excel** and **Copy for Excel**. | Same rows in both. | ☐ |
| 7.3 | Vulnerabilities, Device agent, Publishing → Download Excel / CSV. | Files open; no formulas run. | ☐ |
| 7.4 | Device insights → Excel. | Workbook from the server opens. | ☐ |

## 8. Billing (Stripe test mode)

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 8.1 | Billing → choose a plan → Pay by card (4242…). | Back in the portal; plan active; trial banner gone. | ☐ |
| 8.2 | Stripe dashboard → Webhooks. | Events delivered with 200. | ☐ |
| 8.3 | Admin Center → Billing & invoices. | The subscription and invoice are listed. | ☐ |
| 8.4 | Stripe: cancel the subscription. | Portal shows it ended (after the webhook). | ☐ |

## 9. Partners (MSP)

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 9.1 | Partner invite from a second test tenant; accept in the first. | The partner can switch into the customer; banner shows whose tenant. | ☐ |
| 9.2 | Customer revokes the partner. | Partner loses access at the next request. | ☐ |

## 10. Platform operations (Admin Center)

| # | Do | Expect | ✓ |
| --- | --- | --- | --- |
| 10.1 | Status → Run checks now. | Every check listed with details. | ☐ |
| 10.2 | Status → set a Degraded notice. | Organization → Service status shows it for a customer; clear it again. | ☐ |
| 10.3 | Backups → Back up now. | Complete; rows and size shown. | ☐ |
| 10.4 | Cloud Shell: `node scripts/restore-tables.mjs --list`, then `--day <today> --tables Tenants --dry-run`. | Lists the backup; counts rows without changing anything. | ☐ |
| 10.5 | Run `infra/monitoring/setup-alerts.sh`. | Action group and rules exist (Monitor → Alerts → Alert rules). | ☐ |
| 10.6 | Stop the Function App for 70 minutes (test only). | "Health checks stopped" alert email. Start it again. | ☐ |
| 10.7 | Catalog → Discovery → run a vendor. | Results with Ready / Review / Skip. | ☐ |
| 10.8 | Organizations → the test tenant. | Users, inventory and jobs shown. | ☐ |

## 11. Clean-up

- Remove test extensions and supplemental policies from devices first, then delete them.
- Switch the base policy back to Audit, or delete it.
- Cancel Stripe test subscriptions.
