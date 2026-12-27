// Scripts that run on each device. Kept identical to the PowerShell publisher.
export const WRAPPER = String.raw`param([switch]$Uninstall)
# Intune can start install commands in 32-bit PowerShell; restart in 64-bit so paths and winget resolve correctly
if ($env:PROCESSOR_ARCHITEW6432 -eq 'AMD64') {
    $ps64 = Join-Path $env:windir 'sysnative\WindowsPowerShell\v1.0\powershell.exe'
    if (Test-Path $ps64) {
        $argList = @('-ExecutionPolicy', 'Bypass', '-NoProfile', '-File', $PSCommandPath)
        if ($Uninstall) { $argList += '-Uninstall' }
        & $ps64 @argList
        exit $LASTEXITCODE
    }
}
$Id = '__ID__'
$PinVersion = '__PINVERSION__'   # set only for a rollback: install exactly this version
$AppName = '__NAME__'
$Procs = @(__PROCS__)
$ConflictMode = '__CONFLICT__'
$ConflictMinutes = __MINUTES__
$PreScript = '__PRE64__'
$PostScript = '__POST64__'

$LogDir = Join-Path $env:ProgramData 'NexpatchOnline\Logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Start-Transcript -Path (Join-Path $LogDir ($Id + '.log')) -Append | Out-Null

function Get-Running { foreach ($p in $Procs) { Get-Process -Name $p -ErrorAction SilentlyContinue } }
function Stop-Running { Get-Running | Stop-Process -Force -ErrorAction SilentlyContinue }
function Send-UserMessage([string]$Text) {
    $msg = Join-Path $env:windir 'System32\msg.exe'
    if (Test-Path $msg) { & $msg '*' '/TIME:300' $Text 2>$null }
}
function Invoke-Embedded([string]$Base64, [string]$Label) {
    if (-not $Base64) { return }
    Write-Output "Running the $Label script"
    $code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Base64))
    & ([scriptblock]::Create($code))
}

$ProgramFiles64 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
function Find-Winget {
    Get-ChildItem -Path (Join-Path $ProgramFiles64 'WindowsApps\Microsoft.DesktopAppInstaller_*__8wekyb3d8bbwe\winget.exe') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
}
# Installs App Installer (winget) for all users when it's missing, using Microsoft's own sources.
function Install-AppInstaller {
    Write-Output 'winget is missing. Installing App Installer for all users...'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $ProgressPreference = 'SilentlyContinue'
    # Method 1: Microsoft.WinGet.Client module (Repair-WinGetPackageManager)
    try {
        if (-not (Get-PackageProvider -ListAvailable -Name NuGet -ErrorAction SilentlyContinue)) { Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope AllUsers | Out-Null }
        if (-not (Get-Module -ListAvailable -Name Microsoft.WinGet.Client)) { Install-Module -Name Microsoft.WinGet.Client -Repository PSGallery -Scope AllUsers -Force -AllowClobber | Out-Null }
        Import-Module Microsoft.WinGet.Client -Force
        Repair-WinGetPackageManager -AllUsers -Force -Latest | Out-Null
        if (Find-Winget) { Write-Output 'App Installer installed with Repair-WinGetPackageManager.'; return }
    } catch { Write-Output "Repair-WinGetPackageManager didn't work: $_" }
    # Method 2: Microsoft's release package and its dependencies, provisioned for all users
    try {
        $tmp = Join-Path $env:TEMP ('nexpatchonline-winget-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        $bundle = Join-Path $tmp 'AppInstaller.msixbundle'
        $depsZip = Join-Path $tmp 'Dependencies.zip'
        Invoke-WebRequest -Uri 'https://aka.ms/getwinget' -OutFile $bundle -UseBasicParsing
        Invoke-WebRequest -Uri 'https://github.com/microsoft/winget-cli/releases/latest/download/DesktopAppInstaller_Dependencies.zip' -OutFile $depsZip -UseBasicParsing
        Expand-Archive -Path $depsZip -DestinationPath (Join-Path $tmp 'deps') -Force
        $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
        $deps = @(Get-ChildItem -Path (Join-Path $tmp 'deps') -Recurse -Filter '*.appx' | Where-Object { $_.Directory.Name -eq $arch } | ForEach-Object { $_.FullName })
        Add-AppxProvisionedPackage -Online -PackagePath $bundle -DependencyPackagePath $deps -SkipLicense | Out-Null
        Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
        if (Find-Winget) { Write-Output 'App Installer installed from the Microsoft release package.' }
    } catch { Write-Output "Installing the App Installer release package didn't work: $_" }
}

# winget can fail to start (0xC000007B / 0xC0000135) when the Visual C++ runtime or the App Installer files are missing, damaged or the wrong kind.
# That is fixed on the device, then winget is tried again, so the install does not need a person to step in.
$LoaderErrors = @(-1073741701, -1073741515)
function Install-VCRuntime {
    Write-Output 'winget could not start because a runtime file is missing or damaged. Installing the Microsoft Visual C++ runtime...'
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $ProgressPreference = 'SilentlyContinue'
        $vcArch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
        $vcFile = Join-Path $env:TEMP ("vc_redist.$vcArch.exe")
        Invoke-WebRequest -Uri "https://aka.ms/vs/17/release/vc_redist.$vcArch.exe" -OutFile $vcFile -UseBasicParsing
        $vc = Start-Process -FilePath $vcFile -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
        Write-Output "Visual C++ runtime installer finished with exit code $($vc.ExitCode)"
        Remove-Item -Path $vcFile -Force -ErrorAction SilentlyContinue
    } catch { Write-Output "Installing the Visual C++ runtime didn't work: $_" }
}
function Repair-AppInstaller {
    Write-Output 'Repairing App Installer (winget)...'
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        if (-not (Get-PackageProvider -ListAvailable -Name NuGet -ErrorAction SilentlyContinue)) { Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope AllUsers | Out-Null }
        if (-not (Get-Module -ListAvailable -Name Microsoft.WinGet.Client)) { Install-Module -Name Microsoft.WinGet.Client -Repository PSGallery -Scope AllUsers -Force -AllowClobber | Out-Null }
        Import-Module Microsoft.WinGet.Client -Force
        Repair-WinGetPackageManager -AllUsers -Force -Latest | Out-Null
    } catch { Write-Output "Repairing App Installer didn't work: $_" }
}
# Runs winget and leaves its exit code in $script:WingetExit.
function Invoke-Winget([string[]]$WingetArgs) {
    & $script:Winget.FullName @WingetArgs | Out-Host
    $script:WingetExit = $LASTEXITCODE
    if ($LoaderErrors -contains $script:WingetExit) {
        Write-Output "winget could not start (exit code $($script:WingetExit)). Repairing and trying again."
        Install-VCRuntime | Out-Host
        & $script:Winget.FullName @WingetArgs | Out-Host
        $script:WingetExit = $LASTEXITCODE
    }
    if ($LoaderErrors -contains $script:WingetExit) {
        Repair-AppInstaller | Out-Host
        $found = Find-Winget
        if ($found) { $script:Winget = $found; Set-Location -Path $found.DirectoryName }
        & $script:Winget.FullName @WingetArgs | Out-Host
        $script:WingetExit = $LASTEXITCODE
    }
}

$exit = 0
try {
    $Winget = Find-Winget
    if (-not $Winget) { Install-AppInstaller; $Winget = Find-Winget }
    if (-not $Winget) { Write-Output 'winget (App Installer) could not be installed on this device. Check internet access to PowerShell Gallery, aka.ms and github.com, or install App Installer from the Microsoft Store.'; Stop-Transcript | Out-Null; exit 2 }
    Write-Output "Using winget at $($Winget.FullName)"
    Set-Location -Path $Winget.DirectoryName   # winget finds its runtime files from its own folder when run as SYSTEM

    if (Get-Running) {
        switch ($ConflictMode) {
            'Defer'  { Write-Output "$AppName is running. Asking Intune to retry later."; Stop-Transcript | Out-Null; exit 1618 }
            'Notify' { Send-UserMessage "$AppName will close in $ConflictMinutes minutes to install an update. Please save your work."
                       Start-Sleep -Seconds ($ConflictMinutes * 60); Stop-Running }
            'Wait'   { Send-UserMessage "Please close $AppName so it can be updated. It will close automatically in $ConflictMinutes minutes."
                       $end = (Get-Date).AddMinutes($ConflictMinutes)
                       while ((Get-Running) -and ((Get-Date) -lt $end)) { Start-Sleep -Seconds 30 }
                       Stop-Running }
            default  { Stop-Running }
        }
    }

    $common = @('--id', $Id, '--exact', '--source', 'winget', '--silent', '--scope', 'machine', '--accept-source-agreements', '--disable-interactivity')
    if ($Uninstall) {
        Invoke-Winget (@('uninstall') + $common)
        $exit = $script:WingetExit
        if ($exit -eq -1978335212) { $exit = 0 }   # not installed
    } else {
        Invoke-Embedded $PreScript 'pre-install'
        $pin = @(); if ($PinVersion) { $pin = @('--version', $PinVersion, '--force') }
        Invoke-Winget (@('__ACTION__') + $common + $pin + '--accept-package-agreements')
        $exit = $script:WingetExit
        Write-Output "winget finished with exit code $exit"
        if ($exit -eq -1978335189 -or $exit -eq -1978335135) { $exit = 0 }   # no newer version / already installed
        if ($exit -eq 0) { Invoke-Embedded $PostScript 'post-install' }
    }
} catch {
    Write-Output "Error: $_"
    Write-Output $_.ScriptStackTrace
    $exit = 1
}
# One fixed line the NexpatchOnline agent reads to report this result.
Write-Output ('NEXPATCH-RESULT action={0} exit={1} at={2}' -f $(if ($Uninstall) { 'uninstall' } else { '__ACTION__' }), $exit, (Get-Date).ToUniversalTime().ToString('o'))
Stop-Transcript | Out-Null
exit $exit`;

export const DETECT = String.raw`$Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$Min = '__VER__'
$App = Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '__NAME__*' } | Select-Object -First 1
if ($App) {
    $a = ($App.DisplayVersion -replace '[^\d\.]', '').Trim('.'); $b = ($Min -replace '[^\d\.]', '').Trim('.')
    try { if ([version]$a -ge [version]$b) { Write-Output 'Detected' } } catch { if ($App.DisplayVersion -eq $Min) { Write-Output 'Detected' } }
}
exit 0`;

// Rollback detection: an installed version from __VER__ up to, but not including, __MAX__ (the version rolled back from).
export const DETECT_RANGE = String.raw`$Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
$Min = '__VER__'; $Max = '__MAX__'
$App = Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '__NAME__*' } | Select-Object -First 1
if ($App) {
    $a = ($App.DisplayVersion -replace '[^\d\.]', '').Trim('.'); $b = ($Min -replace '[^\d\.]', '').Trim('.'); $c = ($Max -replace '[^\d\.]', '').Trim('.')
    try { if ([version]$a -ge [version]$b -and [version]$a -lt [version]$c) { Write-Output 'Detected' } } catch { if ($App.DisplayVersion -eq $Min) { Write-Output 'Detected' } }
}
exit 0`;

export const REQUIREMENT = String.raw`$Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
if (Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '__NAME__*' }) { 'Installed' } else { 'NotInstalled' }`;


// Uninstalls an app found by its name in Installed apps, with the silent switches chosen in the packager.
// Used for EXE installers, whose uninstall command lives in the registry, not in the package.
export const UNINSTALL_BY_NAME = String.raw`param([string]$Switches = '')
$Name = '__NAME__'
$LogDir = Join-Path $env:ProgramData 'NexpatchOnline\Logs'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
Start-Transcript -Path (Join-Path $LogDir ('Uninstall-' + ($Name -replace '[^A-Za-z0-9._-]', '_') + '.log')) -Append | Out-Null
$exit = 0
try {
    $Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    $Apps = @(Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like $Name })
    if (-not $Apps) { Write-Output "$Name is not installed."; }
    foreach ($App in $Apps) {
        if ($App.UninstallString -match 'MsiExec(\.exe)?\s+/[IX]\s*(\{[0-9A-Fa-f-]{36}\})') {
            Write-Output "Removing $($App.DisplayName) with Windows Installer"
            $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', $Matches[2], '/qn', '/norestart') -Wait -PassThru
        } else {
            $cmd = if ($App.QuietUninstallString) { $App.QuietUninstallString } else { $App.UninstallString }
            if (-not $cmd) { continue }
            if ($cmd -match '^\s*"([^"]+)"\s*(.*)$') { $exe = $Matches[1]; $rest = $Matches[2] } elseif ($cmd -match '^\s*(\S+\.exe)\s*(.*)$') { $exe = $Matches[1]; $rest = $Matches[2] } else { $exe = $cmd; $rest = '' }
            $argList = if ($App.QuietUninstallString) { $rest } else { ($rest + ' ' + $Switches).Trim() }
            Write-Output "Removing $($App.DisplayName): $exe $argList"
            if ($argList) { $p = Start-Process -FilePath $exe -ArgumentList $argList -Wait -PassThru } else { $p = Start-Process -FilePath $exe -Wait -PassThru }
        }
        Write-Output "Exit code $($p.ExitCode)"
        if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010 -and $p.ExitCode -ne 1641) { $exit = $p.ExitCode }
    }
} catch { Write-Output "Error: $_"; $exit = 1 }
Write-Output ('NEXPATCH-RESULT action=uninstall exit={0} at={1}' -f $exit, (Get-Date).ToUniversalTime().ToString('o'))
Stop-Transcript | Out-Null
exit $exit`;

// Remove unwanted software: uninstalls every app whose name in Installed apps matches __PATTERN__ (a -like pattern).
// Windows Installer apps use msiexec /x; others use the vendor's quiet uninstall command, or the usual silent switch
// for Inno Setup (/VERYSILENT) and NSIS (/S) uninstallers, or the switches the admin typed (__SWITCHES__).
export const REMOVE_APP = String.raw`$Pattern = '__PATTERN__'
$Switches = '__SWITCHES__'
$LogDir = Join-Path $env:ProgramData 'NexpatchOnline\Logs'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
Start-Transcript -Path (Join-Path $LogDir ('Remove-' + ($Pattern -replace '[^A-Za-z0-9._-]', '_') + '.log')) -Append | Out-Null
$exit = 0
try {
    $Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    $Apps = @(Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like $Pattern -and -not $_.SystemComponent })
    if (-not $Apps) { Write-Output "Nothing matching '$Pattern' is installed." }
    foreach ($App in $Apps) {
        if ($App.UninstallString -match 'MsiExec(\.exe)?\s+/[IX]\s*(\{[0-9A-Fa-f-]{36}\})') {
            Write-Output "Removing $($App.DisplayName) $($App.DisplayVersion) with Windows Installer"
            $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/x', $Matches[2], '/qn', '/norestart') -Wait -PassThru
        } else {
            $cmd = if ($App.QuietUninstallString) { $App.QuietUninstallString } else { $App.UninstallString }
            if (-not $cmd) { Write-Output "$($App.DisplayName) has no uninstall command."; $exit = 1; continue }
            if ($cmd -match '^\s*"([^"]+)"\s*(.*)$') { $exe = $Matches[1]; $rest = $Matches[2] } elseif ($cmd -match '^\s*(\S+\.exe)\s*(.*)$') { $exe = $Matches[1]; $rest = $Matches[2] } else { $exe = $cmd; $rest = '' }
            $extra = $Switches
            if (-not $App.QuietUninstallString -and -not $extra) {
                if ((Split-Path $exe -Leaf) -match '^unins\d+\.exe$') { $extra = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' }
                elseif ((Split-Path $exe -Leaf) -match '^(uninst|uninstall|Uninstall)[^\\]*\.exe$') { $extra = '/S' }
            }
            if (-not $App.QuietUninstallString -and -not $extra) { Write-Output "$($App.DisplayName) needs silent uninstall switches. Add them in NexpatchOnline and try again."; $exit = 1; continue }
            $argList = if ($App.QuietUninstallString) { $rest } else { ($rest + ' ' + $extra).Trim() }
            Write-Output "Removing $($App.DisplayName) $($App.DisplayVersion): $exe $argList"
            if ($argList) { $p = Start-Process -FilePath $exe -ArgumentList $argList -Wait -PassThru } else { $p = Start-Process -FilePath $exe -Wait -PassThru }
        }
        Write-Output "Exit code $($p.ExitCode)"
        if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010 -and $p.ExitCode -ne 1641) { $exit = $p.ExitCode }
    }
} catch { Write-Output "Error: $_"; $exit = 1 }
Write-Output ('NEXPATCH-RESULT action=remove exit={0} at={1}' -f $exit, (Get-Date).ToUniversalTime().ToString('o'))
Stop-Transcript | Out-Null
exit $exit`;

// Detection for a removal: "installed" means the app is gone.
export const DETECT_ABSENT = String.raw`$Keys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
if (-not (Get-ItemProperty -Path $Keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '__PATTERN__' -and -not $_.SystemComponent })) { Write-Output 'Removed' }
exit 0`;
