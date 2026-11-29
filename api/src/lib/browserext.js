// Browser extensions for Google Chrome and Microsoft Edge, deployed through Intune as a small Win32 app.
// The package holds install.cmd / install.ps1 and uninstall.cmd / uninstall.ps1. The scripts add the extension to the
// browser's ExtensionInstallAllowlist and, for "force install", to ExtensionInstallForcelist under HKLM\SOFTWARE\Policies.
// Intune checks the result with a PowerShell detection script, so a device that loses the setting gets it back.
//
// The scripts only use cmdlets (no .NET type calls), so they also run under App Control's Constrained Language Mode.

export const BROWSERS = {
  chrome: { label: 'Google Chrome', key: 'SOFTWARE\\Policies\\Google\\Chrome' },
  edge: { label: 'Microsoft Edge', key: 'SOFTWARE\\Policies\\Microsoft\\Edge' }
};
export const STORES = {
  chrome: { label: 'Chrome Web Store', updateUrl: 'https://clients2.google.com/service/update2/crx' },
  edge: { label: 'Microsoft Edge Add-ons', updateUrl: 'https://edge.microsoft.com/extensionwebstorebase/v1/crx' }
};
export const MODES = { force: 'Install it for everyone', allow: 'Allow users to install it' };
export const APP_PREFIX = 'Browser extension: ';
export const MARKER_KEY = 'SOFTWARE\\NexpatchOnline\\BrowserExtensions';
const ID_RE = /^[a-p]{32}$/;

// Accepts an extension ID or a store link (chromewebstore.google.com/detail/<name>/<id>, microsoftedge.microsoft.com/addons/detail/<name>/<id>).
export function parseExtensionId(input) {
  const s = String(input || '').trim().toLowerCase();
  if (ID_RE.test(s)) return s;
  const m = s.match(/(?:^|[/=?#&])([a-p]{32})(?=$|[/?#&])/);
  return m ? m[1] : '';
}
export const targetKey = t => `${t.browser}|${t.id}`;

// Checks what the wizard sent. Returns { name, mode, targets, errors }.
export function cleanConfig(body = {}) {
  const errors = [];
  const name = String(body.name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
  if (!name) errors.push('Give the extension a name, for example "Password manager".');
  const mode = body.mode === 'allow' ? 'allow' : body.mode === 'force' ? 'force' : '';
  if (!mode) errors.push('Choose whether to install it for everyone or only allow users to install it.');
  const targets = [], seen = new Set();
  for (const raw of Array.isArray(body.targets) ? body.targets.slice(0, 2) : []) {
    const browser = raw?.browser;
    if (!BROWSERS[browser]) { errors.push('Choose Google Chrome, Microsoft Edge or both.'); continue; }
    const label = BROWSERS[browser].label;
    const id = parseExtensionId(raw.id);
    if (!id) { errors.push(`${label}: enter the extension ID (32 letters from a to p) or paste its store link.`); continue; }
    const store = browser === 'chrome' ? 'chrome' : (raw.store === 'chrome' ? 'chrome' : 'edge');
    if (seen.has(browser)) { errors.push(`${label} is listed twice.`); continue; }
    seen.add(browser);
    targets.push({ browser, id, store });
  }
  if (!targets.length && !errors.length) errors.push('Choose Google Chrome, Microsoft Edge or both.');
  return { name, mode, targets, errors };
}

// What changes on devices compared with earlier revisions of the same app.
// everTargets: every browser|id this app has deployed; everForced: those it has ever force-installed.
export function plan({ mode, targets, everTargets = [], everForced = [] }) {
  const now = new Set(targets.map(targetKey));
  const split = k => { const [browser, id] = k.split('|'); return { browser, id }; };
  const removeAllow = everTargets.filter(k => !now.has(k)).map(split);
  const removeForce = everForced.filter(k => mode === 'allow' || !now.has(k)).map(split);
  return {
    ensure: targets.map(t => ({ ...t, value: mode === 'force' ? `${t.id};${STORES[t.store].updateUrl}` : '' })),
    removeAllow, removeForce,
    uninstallAllow: [...targets.map(t => ({ browser: t.browser, id: t.id })), ...removeAllow],
    uninstallForce: [...(mode === 'force' ? targets.map(t => ({ browser: t.browser, id: t.id })) : []), ...removeForce]
  };
}
export function nextHistory({ mode, targets, everTargets = [], everForced = [] }) {
  const keys = targets.map(targetKey);
  return { everTargets: [...new Set([...everTargets, ...keys])], everForced: [...new Set([...everForced, ...(mode === 'force' ? keys : [])])] };
}

// ---- Script text ----
const q = s => `'${String(s).replace(/'/g, "''")}'`;               // PowerShell single-quoted string
const ascii = s => String(s).replace(/[^\x20-\x7E]/g, '?');           // comments stay plain ASCII
const crlf = s => s.replace(/\r?\n/g, '\r\n');
const list = items => items.length ? `@(\n${items.map(x => `    @{ ${x} }`).join(',\n')}\n)` : '@()';
const ensureList = p => list(p.ensure.map(t => `Browser = ${q(BROWSERS[t.browser].label)}; Key = ${q(BROWSERS[t.browser].key)}; Id = ${q(t.id)}; Force = ${q(t.value)}`));
const keyList = items => list(items.map(t => `Browser = ${q(BROWSERS[t.browser].label)}; Key = ${q(BROWSERS[t.browser].key)}; Id = ${q(t.id)}`));

const header = (r, what) => `# NexpatchOnline browser extension: ${ascii(r.name)}
# ${what}
# Generated by NexpatchOnline (revision ${r.revision}). Change it in NexpatchOnline, not here.
`;

const COMMON = `
$ErrorActionPreference = 'Stop'
$LogDir = Join-Path $env:ProgramData 'NexpatchOnline\\BrowserExtensions'
function Write-Log([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    try { Add-Content -LiteralPath $LogFile -Value $line } catch { }
    Write-Output $line
}
function Test-ExtensionEntry([string]$Data, [string]$Id) {
    $d = $Data.Trim().ToLowerInvariant()
    return ($d -eq $Id -or $d.StartsWith($Id + ';'))
}
function Get-ListEntries([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    foreach ($name in (Get-Item -LiteralPath $Path).Property) {
        [pscustomobject]@{ Name = $name; Data = [string](Get-ItemPropertyValue -LiteralPath $Path -Name $name) }
    }
}
# Adds the entry, or corrects it when the extension is already listed with other settings.
function Add-ListEntry([string]$Path, [string]$Id, [string]$Value) {
    if (-not (Test-Path -LiteralPath $Path)) { New-Item -Path $Path -Force | Out-Null }
    $entries = @(Get-ListEntries $Path)
    $mine = @($entries | Where-Object { Test-ExtensionEntry $_.Data $Id })
    if ($mine.Count -gt 0) {
        if ($mine[0].Data -ceq $Value) { return 'already set' }
        Set-ItemProperty -LiteralPath $Path -Name $mine[0].Name -Value $Value
        return 'updated'
    }
    $names = @($entries | ForEach-Object { $_.Name })
    $n = 1
    while ($names -contains [string]$n) { $n++ }
    New-ItemProperty -LiteralPath $Path -Name ([string]$n) -Value $Value -PropertyType String -Force | Out-Null
    return 'added'
}
# Removes the extension from a list. Chrome and Edge read a list as 1, 2, 3... and stop at the first gap,
# so the entries that stay are numbered again from 1.
function Remove-ListEntry([string]$Path, [string]$Id) {
    $entries = @(Get-ListEntries $Path)
    $mine = @($entries | Where-Object { Test-ExtensionEntry $_.Data $Id })
    if ($mine.Count -eq 0) { return 0 }
    $keep = @($entries | Where-Object { $_.Name -match '^[0-9]+$' -and -not (Test-ExtensionEntry $_.Data $Id) } | Sort-Object { [int]$_.Name })
    foreach ($e in $entries) {
        if ($e.Name -match '^[0-9]+$' -or (Test-ExtensionEntry $e.Data $Id)) { Remove-ItemProperty -LiteralPath $Path -Name $e.Name }
    }
    $i = 1
    foreach ($e in $keep) {
        New-ItemProperty -LiteralPath $Path -Name ([string]$i) -Value $e.Data -PropertyType String -Force | Out-Null
        $i++
    }
    return $mine.Count
}
`;

function vars(r, p) {
  return `$Mode = ${q(r.mode)}   # force = install it for everyone; allow = users may install it
$AppKey = ${q(r.rowKey)}
$Revision = ${q(String(r.revision))}
$MarkerPath = ${q('HKLM:\\' + MARKER_KEY)}
# Extensions to add.
$Extensions = ${ensureList(p)}
# Entries an earlier revision of this app added that are no longer wanted.
$RemoveAllow = ${keyList(p.removeAllow)}
$RemoveForce = ${keyList(p.removeForce)}
`;
}

export function installScript(r, p = plan(r)) {
  return crlf(`${header(r, 'Adds the extension to the browser policy lists. Intune runs install.cmd, which runs this as SYSTEM.')}${vars(r, p)}${COMMON}
$LogFile = Join-Path $LogDir ('install-' + $AppKey + '.log')
try {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    Write-Log "Installing revision $Revision (mode: $Mode)"
    foreach ($x in $RemoveAllow) {
        $n = Remove-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallAllowlist') $x.Id
        if ($n) { Write-Log "$($x.Browser): removed $($x.Id) from the allow list" }
    }
    foreach ($x in $RemoveForce) {
        $n = Remove-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallForcelist') $x.Id
        if ($n) { Write-Log "$($x.Browser): removed $($x.Id) from the force-install list" }
    }
    foreach ($x in $Extensions) {
        $r = Add-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallAllowlist') $x.Id $x.Id
        Write-Log "$($x.Browser): allow list $r ($($x.Id))"
        if ($Mode -eq 'force') {
            $r = Add-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallForcelist') $x.Id $x.Force
            Write-Log "$($x.Browser): force-install list $r ($($x.Force))"
        }
    }
    if (-not (Test-Path -LiteralPath $MarkerPath)) { New-Item -Path $MarkerPath -Force | Out-Null }
    New-ItemProperty -LiteralPath $MarkerPath -Name $AppKey -Value $Revision -PropertyType String -Force | Out-Null
    Write-Log 'Done. The browser applies the change within a few minutes, or when it next starts.'
    exit 0
} catch {
    Write-Log "Failed: $($_.Exception.Message)"
    exit 1
}
`);
}

export function uninstallScript(r, p = plan(r)) {
  return crlf(`${header(r, 'Removes the extension from the browser policy lists. Intune runs uninstall.cmd, which runs this as SYSTEM.')}$AppKey = ${q(r.rowKey)}
$MarkerPath = ${q('HKLM:\\' + MARKER_KEY)}
$RemoveAllow = ${keyList(p.uninstallAllow)}
$RemoveForce = ${keyList(p.uninstallForce)}
${COMMON}
$LogFile = Join-Path $LogDir ('uninstall-' + $AppKey + '.log')
try {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    Write-Log 'Uninstalling'
    foreach ($x in $RemoveForce) {
        $n = Remove-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallForcelist') $x.Id
        Write-Log "$($x.Browser): removed $n entr$(if ($n -eq 1) { 'y' } else { 'ies' }) for $($x.Id) from the force-install list"
    }
    foreach ($x in $RemoveAllow) {
        $n = Remove-ListEntry ('HKLM:\\' + $x.Key + '\\ExtensionInstallAllowlist') $x.Id
        Write-Log "$($x.Browser): removed $n entr$(if ($n -eq 1) { 'y' } else { 'ies' }) for $($x.Id) from the allow list"
    }
    if (Test-Path -LiteralPath $MarkerPath) { Remove-ItemProperty -LiteralPath $MarkerPath -Name $AppKey -ErrorAction SilentlyContinue }
    Write-Log 'Done. A force-installed extension is removed when the browser next applies policy.'
    exit 0
} catch {
    Write-Log "Failed: $($_.Exception.Message)"
    exit 1
}
`);
}

// Intune treats the app as installed when this exits 0 and writes something to STDOUT.
export function detectionScript(r, p = plan(r)) {
  return crlf(`${header(r, 'Intune detection: the app is installed when every list matches this revision.')}${vars(r, p)}
function Get-Data([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    $item = Get-Item -LiteralPath $Path
    return @($item.Property | ForEach-Object { ([string](Get-ItemPropertyValue -LiteralPath $Path -Name $_)).Trim().ToLowerInvariant() })
}
function Test-Has([string[]]$Data, [string]$Id) { return @($Data | Where-Object { $_ -eq $Id -or $_.StartsWith($Id + ';') }).Count -gt 0 }
try {
    if ((Get-ItemPropertyValue -LiteralPath $MarkerPath -Name $AppKey -ErrorAction Stop) -ne $Revision) { exit 1 }
    foreach ($x in $Extensions) {
        if (-not (Test-Has (Get-Data ('HKLM:\\' + $x.Key + '\\ExtensionInstallAllowlist')) $x.Id)) { exit 1 }
        if ($Mode -eq 'force' -and -not ((Get-Data ('HKLM:\\' + $x.Key + '\\ExtensionInstallForcelist')) -contains $x.Force.ToLowerInvariant())) { exit 1 }
    }
    foreach ($x in $RemoveAllow) { if (Test-Has (Get-Data ('HKLM:\\' + $x.Key + '\\ExtensionInstallAllowlist')) $x.Id) { exit 1 } }
    foreach ($x in $RemoveForce) { if (Test-Has (Get-Data ('HKLM:\\' + $x.Key + '\\ExtensionInstallForcelist')) $x.Id) { exit 1 } }
    Write-Output "Installed (revision $Revision)"
    exit 0
} catch {
    exit 1
}
`);
}

// Intune's installer may run as a 32-bit process; Sysnative reaches 64-bit PowerShell so the policy keys
// land in the 64-bit registry, where the browsers read them.
const cmd = ps => crlf(`@echo off
setlocal
set "PS=%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
if exist "%SystemRoot%\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe" set "PS=%SystemRoot%\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe"
"%PS%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0${ps}"
exit /b %ERRORLEVEL%
`);

export function packageFiles(r) {
  const p = plan(r);
  return {
    'install.cmd': cmd('install.ps1'),
    'install.ps1': installScript(r, p),
    'uninstall.cmd': cmd('uninstall.ps1'),
    'uninstall.ps1': uninstallScript(r, p)
  };
}

export const appName = r => APP_PREFIX + r.name;
export function describe(r) {
  const lines = r.targets.map(t => `${BROWSERS[t.browser].label}: ${t.id}${t.browser === 'edge' && t.store === 'chrome' ? ' (from the Chrome Web Store)' : ''}`);
  return `${r.mode === 'force' ? 'Installs this extension for every user' : 'Lets users install this extension'}.\n${lines.join('\n')}\nManaged by NexpatchOnline.`;
}

export function appBody(r) {
  return {
    '@odata.type': '#microsoft.graph.win32LobApp',
    displayName: appName(r), publisher: 'NexpatchOnline', displayVersion: `1.${r.revision}`,
    description: describe(r),
    notes: 'Managed by NexpatchOnline. Change or remove it from NexpatchOnline (Apps > Browser extensions) rather than here.',
    developer: 'NexpatchOnline', owner: '', informationUrl: 'https://nexpatchonline.com/', privacyInformationUrl: 'https://nexpatchonline.com/legal/privacy.html', isFeatured: false,
    fileName: 'BrowserExtension.intunewin', setupFilePath: 'install.cmd',
    installCommandLine: 'install.cmd', uninstallCommandLine: 'uninstall.cmd',
    installExperience: { runAsAccount: 'system', deviceRestartBehavior: 'suppress', maxRunTimeInMinutes: 15 },
    minimumSupportedWindowsRelease: '1809', msiInformation: null, runAs32bit: false, allowedArchitectures: 'x64,arm64', applicableArchitectures: 'none',
    detectionRules: [{ '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptDetection', enforceSignatureCheck: false, runAs32Bit: false,
      scriptContent: Buffer.from(detectionScript(r), 'utf8').toString('base64') }],
    returnCodes: [{ returnCode: 0, type: 'success' }, { returnCode: 1618, type: 'retry' }]
  };
}

export const assignmentBody = (target, intent) => ({ '@odata.type': '#microsoft.graph.mobileAppAssignment', intent, source: 'direct',
  target: { ...target, deviceAndAppManagementAssignmentFilterId: null, deviceAndAppManagementAssignmentFilterType: 'none' },
  settings: { '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings', notifications: 'hideAll', deliveryOptimizationPriority: 'notConfigured', restartSettings: null, installTimeSettings: null } });

export function wantedTargets({ groupIds = [], allDevices = false }) {
  return [...(allDevices ? [{ '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' }] : []),
    ...groupIds.map(groupId => ({ '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId }))];
}
export const targetSig = t => `${t?.['@odata.type'] || ''}|${t?.groupId || ''}`;
