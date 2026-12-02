# Company access (Admin Center)

Admin Center > **Company access** lists every connected company with one switch per product or function:
Patching, App packaging, App Control, Automation, Device reports, Nightly sync.

- Revoke takes effect within about 30 seconds: the company's menu entries disappear, its actions return a clear
  "turned off for your organization" message, and background jobs (nightly sync, App Control polling, automation
  rules) skip it. Nothing is deleted; granting again restores everything.
- Everything is granted by default, so existing companies keep working. Only switches you change are stored.
- A plan carries **services**: Patching (`apps`), App packaging (`packaging`) and App Control (`appControl`), in any mix.
  Activating a plan, or a card payment, switches those three on or off to match. You can still change them here
  afterwards; a renewal does not undo your change. Browser extensions work with Patching or App packaging, and the
  device agent with Patching or App Control.
- Every change is written to that company's audit log with who made it.
- **Check permissions** asks Microsoft which permission sets the company has approved (apps and patching,
  App Control, Automation). Granting access here does not approve anything in the company's Microsoft tenant;
  the company approves those itself on its Connect page. See PERMISSION-SETS.md.
- Only super admins can change access; super admins and support admins can check permissions.
- To stop a company entirely (nobody can sign in) or make it read-only, use Revoke or Suspend on the Organizations tab.
- Fixed: saving the Organizations settings dialog no longer switches back on a product you had turned off from here.
